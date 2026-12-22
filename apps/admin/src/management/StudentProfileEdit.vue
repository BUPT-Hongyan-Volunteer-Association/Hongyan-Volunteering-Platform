<script setup lang="ts">
import { classNumber, maxLength, pageSize, studentNumber } from '@hongyan/contracts/fields';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, createCommand, getStudentByNumber, getStudentImportRows, updateStudent, type Profile } from '@hongyan/contracts';
import { useListEntry } from '@hongyan/ui/onPageReturn';
import { message, noAccess, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';

const props = defineProps<{ profile: Profile }>();
const route = useRoute(), router = useRouter();
const studentNo = computed(() => String(route.params.studentNo));
const identity = () => [studentNo.value, props.profile.account_id, props.profile.roles.includes('tech_admin')].join('/');
const fields = [
  { key: 'name', label: '姓名' }, { key: 'grade', label: '年级' },
  { key: 'class_name', label: '班级' }, { key: 'college', label: '学院' },
] as const;
type Field = typeof fields[number]['key'];
type Edits = Partial<Record<Field, string>>;

const edits = ref<Edits>({}), reason = ref('');
const saving = ref(false), review = ref(false), notice = ref(''), writeError = ref('');
const command = createCommand();
let generation = 0;

function clearDraft() {
  edits.value = {};
  reason.value = '';
  review.value = false;
  command.confirmed();
}

watch(identity, () => {
  generation++;
  clearDraft();
  saving.value = false;
  notice.value = writeError.value = '';
}, { flush: 'sync' });
onScopeDispose(() => { generation++; });

const { data: student, loading, error, refresh, clear } = usePageRead(identity, async signal => {
  if (!studentNumber.test(studentNo.value)) return;
  try {
    const { data } = await getStudentByNumber({ path: { student_no: studentNo.value }, signal, throwOnError: true });
    return data.data;
  } catch (failure) {
    if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
    if (!signal.aborted) clearDraft();
  }
}, clearDraft);

const batchId = computed(() => typeof route.query.batch === 'string' && /^[\da-f-]{36}$/i.test(route.query.batch) ? route.query.batch : '');
const rowNumber = computed(() => Number(route.query.row));
const importPage = computed(() => pageNumber(route.query.page));
const { data: sourceRow, error: sourceError, refresh: readSource } = usePageRead(
  () => [student.value?.id, batchId.value, importPage.value, rowNumber.value, route.query.errors].join('/'),
  async signal => {
    const number = student.value?.student_no;
    if (!number || !batchId.value || !Number.isSafeInteger(rowNumber.value) || rowNumber.value < 2) return;
    try {
      const { data } = await getStudentImportRows({ path: { id: batchId.value },
        query: { page: importPage.value, page_size: pageSize.maximum, errors_only: route.query.errors === '1' || undefined, locate_row: rowNumber.value }, signal, throwOnError: true });
      return data.data.items.find(row => row.row_number === rowNumber.value && row.student_no === number);
    } catch (failure) {
      if (!signal.aborted && failure instanceof ApiError && (failure.status === 401 || failure.status === 403)) {
        clear();
        clearDraft();
        writeError.value = message(failure);
      }
      throw failure;
    }
  },
);
function sourceValue(field: Field) {
  const row = sourceRow.value;
  if (!row) return;
  const raw = row.raw_values?.[field];
  if (field === 'grade' && row.raw_values && !raw?.trim() && row.grade) return '导入时取 ' + row.grade;
  if (field === 'college' && raw === undefined && !row.college) return;
  return raw?.trim() || row[field] || '未填写';
}

const listOrigin = useListEntry();
const back = computed(() => {
  if (batchId.value) return {
    path: '/manage/imports/' + batchId.value,
    query: { page: route.query.page, row: route.query.row, errors: route.query.errors },
    state: { returnFocus: 'import-row-' + route.query.row, importFilename: window.history.state?.importFilename },
  };
  if (student.value && route.query.workspace === student.value.id)
    return { path: '/manage/students/' + student.value.id + '/detail', query: { students: route.query.students },
      state: { listOrigin: listOrigin.value } };
  const origin = route.query.students;
  return {
    path: '/manage/students',
    query: typeof origin === 'string' && /^\/manage\/students(?:\?|$)/.test(origin) ? router.resolve(origin).query : {},
    state: listOrigin.value,
  };
});

const changes = computed(() => {
  const changed: Edits = {};
  for (const { key } of fields) {
    const value = edits.value[key]?.trim();
    if (value !== undefined && value !== (student.value?.[key] ?? '')) changed[key] = value;
  }
  return changed;
});
const problems = computed(() => {
  const result: Edits = {};
  const { name, grade, class_name } = changes.value;
  if (name === '') result.name = '请填写姓名';
  if (grade && !/^\d{4}$/.test(grade)) result.grade = '年级须为四位年份';
  if (class_name && !classNumber.test(class_name)) result.class_name = '班级须为十位数字，保留开头的 0';
  return result;
});
const canSave = computed(() => !!student.value && !loading.value && !saving.value && !!reason.value.trim()
  && !!Object.keys(changes.value).length && !Object.keys(problems.value).length);

async function save() {
  const current = student.value;
  if (!canSave.value || !current) return;
  const request = generation;
  const changed = changes.value;
  const body = { ...changed, expected_version: current.version, reason: reason.value.trim() };
  saving.value = true;
  writeError.value = notice.value = '';
  try {
    await updateStudent({ path: { id: current.id }, body,
      headers: command.headers('update_student', current.id, body), throwOnError: true });
    if (request !== generation) return;
    clearDraft();
    notice.value = '学生资料已保存';
    await refresh();
  } catch (failure) {
    if (request !== generation) return;
    if (failure instanceof ApiError && failure.body?.code === 'version_conflict') {
      edits.value = changed;
      review.value = true;
      await refresh();
    } else {
      if (noAccess(failure)) {
        clear();
        clearDraft();
      }
      writeError.value = message(failure);
    }
  } finally {
    if (request === generation) saving.value = false;
  }
}
</script>

<template>
  <section class="profile-edit reading-area">
    <RouterLink class="back-link" :to="back">{{ batchId ? '返回建档预览' : '返回学生档案' }}</RouterLink>
    <div class="page-heading"><h1>修正学生资料</h1></div>
    <p v-if="notice" role="status" class="notice">{{ notice }}</p>
    <p v-if="writeError" role="alert">{{ writeError }}</p>
    <p v-if="error" role="alert">{{ error }} <button type="button" @click="refresh()">重新读取档案</button></p>
    <p v-else-if="loading" role="status">正在读取学生档案…</p>
    <form v-else-if="student" @submit.prevent="save">
      <p v-if="sourceRow" class="meta-line">建档批次 {{ batchId.slice(0, 8) }} · 原表第 {{ sourceRow.row_number }} 行</p>
      <p v-if="sourceError" role="alert">原表行读取失败 <button type="button" @click="readSource()">重试读取原行</button></p>
      <div class="identity">
        <label class="form-field">学号<input :value="student.student_no" readonly /></label>
        <span class="state-chip neutral">档案版本 {{ student.version }}</span>
      </div>
      <p v-if="review" role="alert">档案版本已更新，请核对当前值与保留的修改后再保存</p>
      <fieldset class="form-section" :disabled="saving">
        <div class="profile-fields">
          <div v-for="field in fields" :key="field.key" class="form-field">
            <label :for="'edit-' + field.key">{{ field.label }}</label>
            <input :id="'edit-' + field.key" :value="edits[field.key] ?? student[field.key] ?? ''"
              :required="field.key === 'name'" :maxlength="field.key === 'grade' || field.key === 'class_name' ? undefined : maxLength.student_patch[field.key]"
              :inputmode="field.key === 'grade' || field.key === 'class_name' ? 'numeric' : 'text'"
              :aria-invalid="!!problems[field.key]" :aria-describedby="'current-' + field.key"
              @input="edits[field.key] = ($event.target as HTMLInputElement).value" />
            <div :id="'current-' + field.key" class="comparison">
              <small>当前值 · {{ student[field.key] || '未填写' }}</small>
              <small v-if="sourceValue(field.key)">名单值 · {{ sourceValue(field.key) }}</small>
            </div>
            <span v-if="problems[field.key]" class="field-error" role="alert">{{ problems[field.key] }}</span>
          </div>
        </div>
        <label class="form-field">修正原因<textarea v-model="reason" required rows="2" :maxlength="maxLength.student_patch.reason" /></label>
        <div class="page-actions"><button class="primary" :disabled="!canSave">{{ saving ? '正在保存…' : review ? '复核后保存' : '确认保存' }}</button></div>
      </fieldset>
    </form>
    <p v-else-if="!writeError" role="status">未找到可修正的学生档案，请核对学号或前往<RouterLink to="/manage/accounts">账号与角色</RouterLink>查询</p>
  </section>
</template>

<style scoped>
.profile-edit { max-width: 40rem; }
.identity { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
.identity .state-chip { align-self: center; }
.profile-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(15rem, 100%), 1fr)); gap: 16px 24px; }
.form-field input, .form-field textarea { width: 100%; min-width: 0; }
.comparison { display: grid; gap: 2px; }
.form-field small { color: var(--muted); overflow-wrap: anywhere; }
.field-error { color: var(--danger); font-size: var(--text-small); }
</style>
