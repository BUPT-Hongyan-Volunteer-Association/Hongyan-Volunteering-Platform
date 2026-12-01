<script setup lang="ts">
import { fileHash } from '@hongyan/ui/files';
import { useJobPoll } from '@hongyan/ui/useJobPoll';
import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue';
import { message, noAccess, pageNumber } from '@hongyan/ui/usePageRead';
import { useRoute, useRouter } from 'vue-router';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import {
  ApiError,
  commitStudentImport,
  createCommand,
  getStudentImport,
  getStudentImportRows,
  retryStudentImportValidation,
  uploadStudentImport,
  type FieldError,
  type StudentImport,
  type StudentImportRow,
  type StudentImportRowPage,
} from '@hongyan/contracts';
import templateUrl from '../../../../packages/contracts/templates/学生建档导入模板_v1.5.xlsx?url';

const route = useRoute(),
  router = useRouter(),
  command = createCommand();
const title = '建档导入';
const statusLabels = {
  validating: '正在校验',
  invalid: '内容有误',
  ready: '待确认',
  committed: '已建档',
  failed: '系统校验失败',
} as const;
const actionLabels = {
  create: '新建',
  skip_identical: '重复跳过',
  error: '错误',
} as const;
const picker = ref<HTMLInputElement>();
const chosenName = ref('');
const dragging = ref(false);
const batch = ref<StudentImport>();
const rowPage = shallowRef<StudentImportRowPage>();
const rowFailure = ref<{ page: number; message: string }>();
let rowRequest = 0;
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const fileError = ref(''), failedUpload = shallowRef<File>();
const validationError = ref('');
const notice = ref('');
const writeFailure = ref<{ message: string; details: FieldError[] }>();
let routeVersion = 0;
let loadSerial = 0;
let disposed = false;
onUnmounted(() => {
  disposed = true;
});

const batchId = computed(() => (route.params.item ? String(route.params.item) : ''));
const sourceName = computed(() => batchId.value && typeof window.history.state?.importFilename === 'string'
  ? window.history.state.importFilename : '');
const requestedPage = computed(() => pageNumber(route.query.page));
const errorsOnly = computed(() => route.query.errors === '1');
const locatedRow = computed(() => Number(route.query.row) || undefined);
const previousImport = computed(() => {
  const previous = batchId.value && window.history.state?.previousImport;
  if (previous) return {
    path: '/manage/imports/' + previous.id,
    query: { page: previous.page, row: previous.row, errors: previous.errors },
    state: { importFilename: previous.filename },
  };
});
const confirmationIssues = computed(() => new Map(writeFailure.value?.details.map(issue => [issue.row, issue])));
function canCorrect(row: StudentImportRow) {
  return row.student_no && (row.errors?.some(issue => issue.code === 'profile_conflict') ||
    confirmationIssues.value.get(row.row_number)?.code === 'profile_conflict');
}
const statusText = computed(() => (batch.value ? statusLabels[batch.value.status] : ''));
const canCommit = computed(
  () =>
    !!batch.value &&
    batch.value.id === batchId.value &&
    batch.value.status === 'ready' &&
    batch.value.error_count === 0 &&
    !!rowPage.value?.items.length &&
    !loading.value,
);

function display(
  row: StudentImportRow,
  field: 'student_no' | 'name' | 'grade' | 'class_name' | 'college',
) {
  if (field === 'grade') {
    if (row.errors?.some(issue => issue.field === 'grade')) return row.raw_values?.grade || '—';
    if (row.grade) return row.grade + '级';
  }
  return row[field] || row.raw_values?.[field] || '—';
}
const showCollege = computed(() => rowPage.value?.items.some(r => display(r, 'college') !== '—'));
function currentRoute(version: number) {
  return !disposed && version === routeVersion;
}
function stillCurrent(id: string, serial: number) {
  return !disposed && serial === loadSerial && batchId.value === id;
}
function readFailed(reason: unknown, page?: number) {
  if (noAccess(reason)) {
    loadSerial++;
    rowRequest++;
    loading.value = false;
    failedUpload.value = undefined;
    fileError.value = validationError.value = '';
    batch.value = undefined;
    rowPage.value = undefined;
    writeFailure.value = undefined;
  } else if (page !== undefined) {
    rowFailure.value = { page, message: message(reason) };
    return;
  }
  error.value = message(reason);
}
async function loadRows(page: number, serial = loadSerial) {
  const current = batch.value;
  if (!current) return;
  const request = ++rowRequest;
  const isCurrent = () => request === rowRequest && stillCurrent(current.id, serial);
  rowFailure.value = undefined;
  try {
    const { data } = await getStudentImportRows({
      path: { id: current.id },
      query: { page, page_size: 100, errors_only: errorsOnly.value || undefined, locate_row: locatedRow.value },
      throwOnError: true,
    });
    if (!isCurrent()) return;
    rowPage.value = data.data;
    if (route.query.row) {
      await nextTick();
      if (isCurrent()) document.getElementById('import-row-' + route.query.row)?.focus();
    }
  } catch (reason) {
    if (isCurrent()) readFailed(reason, page);
  }
}
async function loadBatch(id: string, { quiet = false, signal }: { quiet?: boolean; signal?: AbortSignal } = {}) {
  const serial = signal ? loadSerial : ++loadSerial;
  error.value = '';
  if (!quiet) {
    loading.value = !!id;
    batch.value = undefined;
    rowPage.value = undefined;
    rowFailure.value = undefined;
  }
  if (!id) return false;
  try {
    const data = (await getStudentImport({ path: { id }, signal, throwOnError: true })).data.data;
    if (signal?.aborted || !stillCurrent(id, serial)) return false;
    const previous = batch.value;
    batch.value = data;
    // Validation publishes its rows atomically on transition. Intermediate status reads need no row page.
    if (!signal || previous?.status !== data.status) await loadRows(requestedPage.value, serial);
    return true;
  } catch (reason) {
    if (!signal?.aborted && stillCurrent(id, serial)) readFailed(reason);
    return false;
  } finally {
    if (stillCurrent(id, serial)) loading.value = false;
  }
}
const pollNow = useJobPoll(() => batch.value?.status === 'validating' ? batch.value.id : undefined, 800,
  (id, signal) => loadBatch(id, { quiet: true, signal }));
function openPicker() {
  if (!busy.value) picker.value?.click();
}
function acceptFile(next: File | undefined) {
  if (!next || busy.value) return;
  fileError.value = chosenName.value = '';
  failedUpload.value = undefined;
  if (!/\.xlsx$/i.test(next.name) || next.size > 5_242_880) {
    fileError.value = '请选择不超过 5 MB 的 .xlsx 学生建档模板';
    return;
  }
  chosenName.value = next.name;
  void uploadFile(next);
}
function choose(event: Event) {
  const input = event.target as HTMLInputElement;
  acceptFile(input.files?.[0]);
  input.value = '';
}
function drop(event: DragEvent) {
  dragging.value = false;
  acceptFile(event.dataTransfer?.files?.[0]);
}
function dragOver() {
  if (!busy.value) dragging.value = true;
}
function dragLeave() {
  dragging.value = false;
}
async function uploadFile(source: File) {
  if (busy.value) return;
  const version = routeVersion;
  busy.value = true;
  fileError.value = '';
  failedUpload.value = undefined;
  writeFailure.value = undefined;
  notice.value = '';
  try {
    const hash = await fileHash(source);
    const headers = command.headers('upload_student_import', '', { file: [source.name, hash] });
    const result = await uploadStudentImport({
      body: { file: source },
      headers,
      throwOnError: true,
    });
    command.confirmed();
    if (!currentRoute(version)) return;
    chosenName.value = '';
    notice.value = '文件已受理，正在校验…';
    const page = rowPage.value?.page ?? requestedPage.value;
    const previous = batch.value && batch.value.status !== 'committed' ? {
      id: batch.value.id, page, row: route.query.row, errors: route.query.errors, filename: sourceName.value,
    } : null;
    const target = { path: '/manage/imports/' + result.data.data.id, state: { importFilename: source.name, previousImport: previous } };
    if (batchId.value) await router.push(target);
    else await router.replace(target);
  } catch (reason) {
    if (!currentRoute(version)) return;
    fileError.value = message(reason);
    if (noAccess(reason)) readFailed(reason);
    else if (!(reason instanceof ApiError) || !reason.status || reason.status >= 500 || reason.status === 429)
      failedUpload.value = source;
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function commit() {
  const current = batch.value;
  if (!current || !canCommit.value || busy.value) return;
  const version = routeVersion;
  busy.value = true;
  error.value = '';
  writeFailure.value = undefined;
  const body = { expected_version: current.version, source_hash: current.source_hash };
  try {
    const result = await commitStudentImport({
      path: { id: current.id },
      body,
      headers: command.headers('commit_student_import', current.id, body),
      throwOnError: true,
    });
    command.confirmed();
    if (!currentRoute(version)) return;
    batch.value = result.data.data;
    notice.value = '已确认建档，可在学生档案中查到新学生';
    await loadBatch(current.id, { quiet: true });
  } catch (reason) {
    if (!currentRoute(version)) return;
    const details = reason instanceof ApiError && reason.status === 409 ? reason.body?.details : undefined;
    writeFailure.value = { message: message(reason), details: details ?? [] };
    await loadBatch(current.id, { quiet: true });
  } finally {
    if (!disposed) busy.value = false;
  }
}
async function retry() {
  const current = batch.value;
  if (!current || current.id !== batchId.value || busy.value) return;
  const version = routeVersion;
  busy.value = true;
  validationError.value = '';
  const body = { expected_version: current.version };
  try {
    const result = await retryStudentImportValidation({
      path: { id: current.id },
      body,
      headers: command.headers('retry_student_import_validation', current.id, body),
      throwOnError: true,
    });
    command.confirmed();
    if (!currentRoute(version)) return;
    batch.value = result.data.data;
    notice.value = '已重新排队校验…';
    void pollNow();
  } catch (reason) {
    if (!currentRoute(version)) return;
    if (noAccess(reason)) readFailed(reason);
    else {
      validationError.value = message(reason);
      if (reason instanceof ApiError && reason.status === 409) await loadBatch(current.id, { quiet: true });
    }
  } finally {
    if (!disposed) busy.value = false;
  }
}
watch(
  [batchId, requestedPage, errorsOnly, locatedRow],
  ([id, page, errors], [previousId, , previousErrors]) => {
    if (id && id === previousId) {
      if (errors !== previousErrors) rowPage.value = undefined;
      void loadRows(page);
      return;
    }
    routeVersion++;
    fileError.value = validationError.value = notice.value = '';
    failedUpload.value = undefined;
    chosenName.value = '';
    writeFailure.value = undefined;
    void loadBatch(id);
  },
  { immediate: true },
);
</script>

<template>
  <div class="page-heading reading-area">
    <div class="page-title">
      <h1>{{ title }}</h1>
      <span v-if="batch" class="state-chip" :class="{
        attention: batch.status === 'invalid' || batch.status === 'failed',
        neutral: batch.status === 'validating',
      }">{{ statusText }}</span>
    </div>
    <a class="button" :href="templateUrl" download="学生建档导入模板_v1.5.xlsx">下载空白模板</a>
  </div>
  <input
    ref="picker"
    tabindex="-1"
    class="file-input"
    type="file"
    accept=".xlsx"
    aria-label="名单文件"
    @change="choose"
  />
  <div
    v-if="!batchId && !busy"
    class="dropzone reading-area"
    :class="{ dragging }"
    role="button"
    tabindex="0"
    aria-label="选择或拖入学生建档模板"
    @click="openPicker"
    @keydown.enter.prevent="openPicker"
    @keydown.space.prevent="openPicker"
    @dragover.prevent="dragOver"
    @dragleave.prevent="dragLeave"
    @drop.prevent="drop"
  >
    <UiIcon name="Upload" />
    <p>{{ dragging ? '松开即上传' : '拖拽文件到此处，或点击选择' }}</p>
    <small v-if="chosenName">{{ chosenName }}</small>
  </div>
  <p v-if="busy && !batchId" role="status">正在上传 {{ chosenName }}…</p>
  <p v-if="fileError" role="alert">{{ fileError }}
    <button v-if="failedUpload" :disabled="busy" @click="uploadFile(failedUpload)">重试上传</button>
    <button v-else :disabled="busy" @click="openPicker">重新选择名单</button>
  </p>
  <p v-if="validationError" role="alert">{{ validationError }}</p>
  <p v-if="error" role="alert">{{ error }} <button v-if="batchId" type="button" @click="batch?.status === 'validating' ? pollNow() : loadBatch(batchId)">重试读取</button></p>
  <p v-if="notice" role="status" class="notice">{{ notice }}</p>
  <section v-if="writeFailure" class="conflict-panel" role="alert">
    <p><strong>确认未完成：</strong>{{ writeFailure.message }}</p>
    <ul>
      <li v-for="(item, index) in writeFailure.details" :key="index">
        <RouterLink v-if="item.row" :to="{ path: route.path, query: { row: item.row } }">定位原表第 {{ item.row }} 行</RouterLink> {{ item.message }}
      </li>
    </ul>
    <p v-if="writeFailure.details.length">整批未写入。请按原表行号核对资料，完成修正后重新上传</p>
  </section>
  <p v-if="loading && !batch" role="status">正在读取批次…</p>
  <section v-else-if="batch" class="batch-summary reading-area">
    <div class="page-title">
      <h2>批次 {{ batch.id.slice(0, 8) }}</h2>
    </div>
    <dl>
      <template v-if="sourceName"><dt>文件名</dt><dd>{{ sourceName }}</dd></template>
      <dt>数据行</dt>
      <dd>非空 {{ batch.row_count }} 行 · 新建 {{ batch.created_count }} 行 · 跳过 {{ batch.skipped_count }} 行 · 错误 {{ batch.error_count }} 行</dd>
    </dl>
    <details><summary>技术详情</summary><p class="hash">原文件摘要 {{ batch.source_hash }}</p></details>
    <div class="page-actions">
      <button v-if="batch.status !== 'validating'" type="button" :disabled="busy" @click="openPicker">
        {{ batch.status === 'committed' ? '开始新批次' : '重新选择文件' }}
      </button>
      <RouterLink v-if="previousImport" class="button compact" :to="previousImport">查看重传前批次</RouterLink>
    </div>
    <p v-if="batch.error_message" role="alert">{{ batch.error_message }}</p>
    <div v-if="canCommit" class="page-actions">
      <button class="primary" type="button" :disabled="busy || loading" @click="commit">
        {{ busy ? '正在确认…' : '确认建档' }}
      </button>
    </div>
    <div v-else-if="batch.status === 'failed'" class="page-actions">
      <button class="primary" type="button" :disabled="busy" @click="retry">
        {{ busy ? '正在重试…' : '重试原批次' }}
      </button>
    </div>
    <p v-else-if="batch.status === 'invalid'" class="notice">名单有误请修正源文件，档案有误可从对应行修正资料。核对后重新选择文件上传</p>
    <p v-else-if="batch.status === 'committed'" class="notice">
      已建档 <RouterLink class="button compact" to="/manage/students">查看学生档案</RouterLink>
    </p>
  </section>
  <p v-if="batch && rowFailure" role="alert">
    第 {{ rowFailure.page }} 页明细读取失败。{{ rowFailure.message }}
    <button type="button" @click="loadRows(rowFailure.page)">重试第 {{ rowFailure.page }} 页</button>
  </p>
  <StatusFilter v-if="batch && (batch.error_count || errorsOnly)" label="预览范围" :model-value="errorsOnly ? 'errors' : 'all'"
    :options="{ all: '全部行', errors: '仅看错误行' }"
    @update:model-value="router.replace({ query: { errors: $event === 'errors' ? '1' : undefined } })" />
  <p v-if="errorsOnly && rowPage && !rowPage.total">当前批次没有预览错误行</p>
  <section v-if="batch && rowPage?.items.length" class="batch-rows">
    <h2>逐行预览</h2>
    <div class="scroll-table">
      <table>
        <caption>按原表行号核对资料</caption>
        <thead>
          <tr>
            <th scope="col">原表行</th>
            <th scope="col">学号</th>
            <th scope="col">姓名</th>
            <th scope="col">年级</th>
            <th scope="col">班级</th>
            <th v-if="showCollege" scope="col">学院</th>
            <th scope="col">处理</th>
            <th scope="col">核对与修正</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rowPage.items"
            :key="row.row_number"
            :id="'import-row-' + row.row_number"
            :data-row="row.row_number"
            tabindex="-1"
            :class="{ 'row-error': row.action === 'error' }"
          >
            <th scope="row"><RouterLink v-if="errorsOnly" :to="{ path: route.path, query: { row: row.row_number } }"
              :aria-label="'在全部行中定位原表第 ' + row.row_number + ' 行'">{{ row.row_number }}</RouterLink><template v-else>{{ row.row_number }}</template></th>
            <td>{{ display(row, 'student_no') }}</td>
            <td>{{ display(row, 'name') }}</td>
            <td>{{ display(row, 'grade') }}</td>
            <td>{{ display(row, 'class_name') }}</td>
            <td v-if="showCollege">{{ display(row, 'college') }}</td>
            <td>
              <span class="state-chip" :class="{ attention: row.action === 'error', neutral: row.action === 'skip_identical' }">
                {{ actionLabels[row.action as keyof typeof actionLabels] }}
              </span>
            </td>
            <td class="row-errors">
              <p v-for="(issue, index) in row.errors" :key="index">{{ issue.message }}</p>
              <p v-if="confirmationIssues.has(row.row_number)">确认时发现：{{ confirmationIssues.get(row.row_number)?.message }}</p>
              <RouterLink v-if="canCorrect(row)" class="button compact" :to="{
                path: '/manage/students/' + row.student_no + '/edit',
                query: { batch: batch.id, row: row.row_number, page: rowPage.page, errors: route.query.errors },
                state: { importFilename: sourceName },
              }">修正资料</RouterLink>
              <span v-else-if="!row.errors?.length && !confirmationIssues.has(row.row_number)">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <Pager v-if="rowPage.total > rowPage.page_size" :page="rowPage.page" :size="rowPage.page_size" :total="rowPage.total" @change="router.replace({ query: { ...route.query, page: $event, row: undefined } })" />
  </section>
</template>

<style scoped>
.file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
.dropzone {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 42px 20px;
  margin: 4px 0 18px;
  border: 1.5px dashed var(--field-line);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--muted);
  text-align: center;
  cursor: pointer;
  transition: border-color 0.14s, background-color 0.14s;
}
.dropzone:hover,
.dropzone:focus-visible {
  border-color: var(--brand);
  background: var(--brand-tint);
  color: var(--brand);
}
.dropzone.dragging {
  border-color: var(--brand);
  border-style: solid;
  background: var(--brand-tint);
  color: var(--brand);
}
.dropzone .ui-icon {
  width: 28px;
  height: 28px;
}
.dropzone p {
  margin: 0;
  color: var(--ink);
  font-size: 15px;
}
.dropzone small {
  color: var(--muted);
}
@media (max-width: 700px) {
  .dropzone {
    padding: 30px 14px;
  }
}
.batch-summary {
  margin-top: 24px;
}
.batch-summary dl {
  gap: 8px 20px;
}
.hash {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.batch-rows {
  margin-top: 28px;
}
.row-error > * {
  background: #fff8f6;
}
.row-error > :first-child {
  box-shadow: inset 3px 0 var(--danger);
}
.row-errors {
  white-space: normal;
  min-width: 16rem;
  color: var(--danger);
  font-size: 13px;
}
.row-errors p {
  margin: 0;
}
.row-errors .button {
  margin-top: 4px;
}
.batch-rows tr:focus {
  outline: 2px solid var(--brand);
  outline-offset: -2px;
}
.conflict-panel {
  margin: 16px 0;
  padding: 12px 16px;
  background: #fff4f0;
  color: var(--danger);
  border-radius: var(--radius);
}
.conflict-panel p {
  margin: 4px 0;
}
.conflict-panel ul {
  margin: 8px 0;
  padding-left: 20px;
}
</style>
