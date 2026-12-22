<script setup lang="ts">
import { maxFileBytes } from '@hongyan/contracts/uploads';
import FormLeaveGuard from '../FormLeaveGuard.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import ActivityDateField from '@hongyan/ui/ActivityDateField.vue';
import RecruitmentEditor from './RecruitmentEditor.vue';
import WeeklyExceptions from './WeeklyExceptions.vue';
import { formValues, buildPatch, recruitmentValues, recruitmentPatch, changedRecruitmentFields, rebaseRecruitment, copyRecruitmentField, type RecruitmentField } from './activityForm';
import { campuses } from '@hongyan/contracts/activity';
import { ref, computed, watch, nextTick, onScopeDispose } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  ApiError,
  isCsrfMismatch,
  createActivity,
  getManagedActivity,
  updateActivityDraft,
  submitActivity,
  withdrawActivityReview,
  createCommand,
  type ActivityInputWritable as ActivityInput,
  type ActivityDraftPatchWritable as ActivityDraftPatch,
  type ManagedActivityDetail,
  type ActivityRevision,
  type WeeklySchedule,
} from '@hongyan/contracts';

import UiIcon from '@hongyan/ui/UiIcon.vue';
import { useFormSession } from '@hongyan/ui/formSession';
import { noAccess } from '@hongyan/ui/usePageRead';
import ActivityHistory from './ActivityHistory.vue';
import { fieldGroups, fieldLabel, fieldValue, activityFields as fields } from '@hongyan/ui/activityFields';
import {
  revisionLabels,
} from '@hongyan/ui/activityDisplay';

const props = defineProps<{ writesPaused?: boolean; snapshot?: ManagedActivityDetail }>();
const emit = defineEmits<{ loaded: [detail: ManagedActivityDetail]; denied: [] }>();
const route = useRoute(),
  router = useRouter(),
  id = computed(() => String(route.params.id ?? ''));
const detail = ref<ManagedActivityDetail>(),
  form = ref<Record<string, string>>({}),
  base = ref<Record<string, string>>({});
const contactRows = ref<string[]>(['']);
const savedContacts = computed(() => detail.value?.working_snapshot.content.contacts ?? []);
const contacts = computed(() => contactRows.value.map((value) => value.trim()).filter(Boolean));
const contactsChanged = computed(
  () =>
    contacts.value.length !== savedContacts.value.length ||
    contacts.value.some((value, index) => value !== savedContacts.value[index]),
);
function resetContacts(item?: ActivityRevision['content']) {
  const values = item?.contacts ?? [];
  contactRows.value = values.length ? [...values] : [''];
}
async function changeContactRows(remove?: number) {
  if (remove === undefined) contactRows.value.push('');
  else contactRows.value.splice(remove, 1);
  if (!contactRows.value.length) contactRows.value.push('');
  await nextTick();
  const index = Math.min(remove ?? contactRows.value.length - 1, contactRows.value.length - 1);
  document.getElementById('activity-contact-' + index)?.focus();
}
const recruitment = ref(recruitmentValues());
const savedRecruitment = computed(() => recruitmentValues(detail.value?.working_snapshot.content));
const recruitmentEdits = computed(() => changedRecruitmentFields(savedRecruitment.value, recruitment.value));
const unresolved = ref<RecruitmentField[]>([]);
const batchFields = ['registration_mode','allow_multiple_roles','allow_multiple_slots','registration_items'] as const;
function conflictSummary(key: RecruitmentField, data: ReturnType<typeof recruitmentValues>) {
  const config = recruitmentPatch(data);
  return key === 'registration_mode'
    ? batchFields.map(field => fieldLabel(field) + '　' + fieldValue(field,config[field])).join('\n')
    : fieldValue(key,config[key]);
}
function resolveRecruitment(key: RecruitmentField, useLatest: boolean) {
  if (useLatest) {
    const latest = recruitmentValues(detail.value?.working_snapshot.content);
    const keys = key === 'registration_mode' ? batchFields : [key];
    for (const field of keys) copyRecruitmentField(recruitment.value, latest, field);
  }
  unresolved.value = unresolved.value.filter(field => field !== key);
}
const quotaField = (key: string) => key === 'capacity' || key === 'waitlist_capacity';
const reason = ref(''),
  message = ref(''),
  confirmation = ref<{ id: string; text: string }>(),
  readError = ref(''),
  fieldErrors = ref<Record<string, string>>({}),
  busy = ref(false),
  loading = ref(false),
  conflict = ref(false);
watch(
  () => ({ ...form.value }),
  (values, previous) => {
    if (!Object.keys(fieldErrors.value).length) return;
    for (const [key] of fields) {
      if (values[key] === previous[key]) continue;
      delete fieldErrors.value[key];
      if (key === 'group_qr_id' && values.group_qr_id)
        delete fieldErrors.value.group_join_instructions;
      if (key.startsWith('duration_')) delete fieldErrors.value.schedule;
    }
    if (!Object.keys(fieldErrors.value).length) message.value = '';
  },
);
watch(contacts, () => {
  if (fieldErrors.value.contacts) {
    delete fieldErrors.value.contacts;
    if (!Object.keys(fieldErrors.value).length) message.value = '';
  }
});
const pending = computed(() => detail.value?.current_review?.status === 'pending');
const readonly = computed(
  () =>
    !!pending.value ||
    ['cancelled', 'completed', 'archived'].includes(detail.value?.activity.status ?? ''),
);
const versionUnavailable = computed(() => loading.value || !!readError.value);
const formDisabled = computed(() => readonly.value || busy.value || versionUnavailable.value);
const restore = ref<ActivityRevision['content']>();
type Exceptions = Pick<WeeklySchedule, 'excluded_dates' | 'additional_slots'>;
const exceptionKeys = ['excluded_dates', 'additional_slots'] as const;
const exceptionEdits = ref<Exceptions>({}), displacedExceptions = ref<Exceptions>({});
const sameList = (a: unknown, b: unknown) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
const originalSchedule = computed(() => (restore.value ?? detail.value?.working_snapshot.content)?.schedule);
const weekly = computed(() => originalSchedule.value?.schedule_type === 'weekly' ? { ...originalSchedule.value, ...exceptionEdits.value } : undefined);
function editExceptions(change: Exceptions) {
  if (originalSchedule.value?.schedule_type !== 'weekly') return;
  Object.assign(exceptionEdits.value, change);
  for (const key of exceptionKeys) {
    if (sameList(exceptionEdits.value[key], originalSchedule.value[key]))
      delete exceptionEdits.value[key];
  }
}
function rebaseExceptions(latest: ActivityRevision['content']['schedule']) {
  const previous = detail.value?.working_snapshot.content.schedule;
  const local = weekly.value;
  if (!local || previous?.schedule_type !== 'weekly') return;
  for (const key of exceptionKeys) {
    const remote = latest?.schedule_type === 'weekly' ? latest[key] : undefined;
    if (sameList(local[key], previous[key]) || (latest?.schedule_type === 'weekly' &&
      (sameList(remote, previous[key]) || sameList(local[key], remote)))) continue;
    displacedExceptions.value = { ...displacedExceptions.value, [key]: local[key] ?? [] };
    if (restore.value && latest?.schedule_type === 'weekly')
      exceptionEdits.value = { ...exceptionEdits.value, [key]: remote ?? [] };
    else delete exceptionEdits.value[key];
  }
}
const accessDenied = ref(false);
function revokeEditor() {
  accessDenied.value = true;
  serial++;
  imageRequest++;
  imageLoading.value = false;
  detail.value = restore.value = undefined;
  base.value = form.value = {};
  contactRows.value = [''];
  recruitment.value = recruitmentValues();
  reason.value = '';
  unresolved.value = [];
  exceptionEdits.value = displacedExceptions.value = {};
  fieldErrors.value = {};
  emit('denied');
  if (!id.value) window.dispatchEvent(new Event('hongyan-roles-changed'));
}
const imageLoading = ref(false);
let imageRequest = 0;
const options = [
  { value: '', label: '请选择校区' },
  ...campuses.map((value) => ({ value, label: value })),
];
function requirement(key: string) {
  if (['group_join_instructions', 'group_qr_id'].includes(key)) return '至少一项';
  if (['precautions', 'related_notes', 'safety_notes'].includes(key)) return '选填';
  return '';
}
function selectImage(event: Event) {
  const input = event.target as HTMLInputElement,
    file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const n = ++imageRequest;
  imageLoading.value = false;
  delete fieldErrors.value.group_qr_id;
  if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > maxFileBytes) {
    fieldErrors.value.group_qr_id = '请选择不超过 5 MB 的 PNG 或 JPEG 图片';
    return;
  }
  imageLoading.value = true;
  const reader = new FileReader();
  reader.onload = () => {
    if (n === imageRequest) form.value.group_qr_id = String(reader.result);
  };
  reader.onerror = () => {
    if (n === imageRequest) fieldErrors.value.group_qr_id = '读取失败，请重新选择图片';
  };
  reader.onloadend = () => {
    if (n === imageRequest) imageLoading.value = false;
  };
  reader.readAsDataURL(file);
}
function restoreVersion(item: ActivityRevision['content']) {
  restore.value = item;
  displacedExceptions.value = {};
  exceptionEdits.value = {};
  resetContacts(item);
  recruitment.value = recruitmentValues(item);
  form.value = formValues(item);
}
let serial = 0;
let mounted = true;
onScopeDispose(() => {
  mounted = false;
  serial++;
  imageRequest++;
});
async function load(preserve = false, snapshot?: ManagedActivityDetail) {
  const keepContacts = preserve && contactsChanged.value;
  const previousRecruitment = savedRecruitment.value;
  const n = ++serial,
    local = Object.entries(form.value).filter(([k, v]) => v !== base.value[k]);
  loading.value = true;
  readError.value = '';
  message.value = '';
  fieldErrors.value = {};
  conflict.value = false;
  try {
    const data =
      snapshot ??
      (id.value
        ? (await getManagedActivity({ path: { id: id.value }, throwOnError: true })).data.data
        : undefined);
    if (n !== serial) return;
    if (preserve) rebaseExceptions(data?.working_snapshot.content.schedule);
    else {
      restore.value = undefined;
      exceptionEdits.value = {};
      displacedExceptions.value = {};
    }
    detail.value = data;
    if (data && !snapshot) emit('loaded', data);
    if (!keepContacts) resetContacts(data?.working_snapshot.content);
    const latest = recruitmentValues(data?.working_snapshot.content);
    if (preserve) {
      const { merged, conflicts } = rebaseRecruitment(previousRecruitment, recruitment.value, latest);
      recruitment.value = merged;
      unresolved.value = [...new Set([...unresolved.value, ...conflicts])];
    } else {
      recruitment.value = latest;
      unresolved.value = [];
    }
    base.value = formValues(data?.working_snapshot.content);
    form.value = { ...base.value, ...(preserve ? Object.fromEntries(local) : {}) };
  } catch (e) {
    if (n === serial) {
      if (preserve && detail.value && !noAccess(e)) conflict.value = true;
      else detail.value = undefined;
      readError.value = e instanceof Error ? e.message : '读取失败';
      if (noAccess(e)) revokeEditor();
    }
  } finally {
    if (n === serial) loading.value = false;
  }
}
function report(e: unknown) {
  message.value = e instanceof Error ? e.message : '操作失败';
  if (e instanceof ApiError) {
    conflict.value = e.status === 409;
    fieldErrors.value = Object.fromEntries(
      (e.body?.details ?? []).map((d) => {
        const field = d.field?.replace(/^schedule\./, '') ?? '';
        if (field.startsWith('contacts.')) {
          const filledRows = contactRows.value.flatMap((value, index) =>
            value.trim() ? [index + 1] : [],
          );
          return [
            'contacts',
            '第 ' + filledRows[Number(field.split('.')[1])] + ' 项联系方式不能为空',
          ];
        }
        return [field, d.message];
      }),
    );
  }
}
function payload(partial: boolean) {
  const patch = buildPatch(form.value, base.value, detail.value?.working_snapshot.content, restore.value,
    contactsChanged.value ? contacts.value : undefined, partial);
  if (weekly.value && Object.keys(exceptionEdits.value).length) {
    const schedule = (patch.schedule as WeeklySchedule | undefined) ?? weekly.value;
    patch.schedule = { ...schedule, ...exceptionEdits.value };
  }
  const config = recruitmentPatch(recruitment.value);
  if (!partial || recruitmentEdits.value.includes('registration_mode')) Object.assign(patch, config);
  else for (const field of recruitmentEdits.value) patch[field] = config[field];
  if (recruitment.value.registration_mode === 'batch') {
    delete patch.capacity;
    delete patch.waitlist_capacity;
  }
  return patch;
}
const command = createCommand();
const savedNew = ref(false);
const { recover } = useFormSession();
const sessionNeedsCheck = ref(false);
async function checkEditorSession() {
  const target = id.value;
  sessionNeedsCheck.value = true;
  const recovery = await recover();
  if (!mounted || id.value !== target || recovery === 'changed') return;
  if (recovery === 'ready') {
    try {
      if (target) {
        const { data } = await getManagedActivity({ path: { id: target }, throwOnError: true });
        if (!mounted || id.value !== target) return;
        emit('loaded', data.data);
      }
      sessionNeedsCheck.value = false;
      message.value = '会话已更新，填写内容已保留。请核对后重新提交。';
      return;
    } catch (reason) {
      if (!mounted || id.value !== target) return;
      if (noAccess(reason)) { revokeEditor(); return; }
    }
  }
  message.value = '会话或活动权限尚未核实，填写内容已保留。再次提交时将先重新核实。';
}
const withdrawDialog = ref<InstanceType<typeof ConfirmAction>>();
const withdrawDisabled = computed(() => !pending.value || props.writesPaused || busy.value
  || versionUnavailable.value || conflict.value || !reason.value.trim());
async function confirmWithdraw() {
  if (withdrawDisabled.value) return;
  const dialog = withdrawDialog.value;
  await run('withdraw');
  dialog?.close();
}
watch(() => detail.value?.current_review?.id, () => { reason.value = ''; });

async function run(action: 'save' | 'submit' | 'withdraw') {
  if (
    unresolved.value.length || imageLoading.value ||
    busy.value || versionUnavailable.value ||
    props.writesPaused ||
    (action === 'save' && id.value && !dirty.value)
  )
    return;
  busy.value = true;
  fieldErrors.value = {};
  confirmation.value = undefined;
  message.value = '';
  const target = id.value;
  const path = { id: target };
  let nextId = target;
  try {
    if (sessionNeedsCheck.value) { await checkEditorSession(); return; }
    if (action === 'save' && !target) {
      const body = payload(false) as ActivityInput;
      const result = await createActivity({
        headers: command.headers('create', target, body),
        body,
        throwOnError: true,
      });
      nextId = result.data.data.id;
      savedNew.value = true;
    } else {
      const d = detail.value!;
      if (action === 'save') {
        const body = {
          ...payload(true),
          expected_version: d.activity.version,
        } as ActivityDraftPatch;
        await updateActivityDraft({
          path,
          headers: command.headers(action, target, body),
          body,
          throwOnError: true,
        });
      } else if (action === 'submit') {
        const body = { expected_version: d.activity.version };
        await submitActivity({
          path,
          headers: command.headers(action, target, body),
          body,
          throwOnError: true,
        });
      } else {
        const r = d.current_review!,
          body = { expected_version: r.version, reason: reason.value };
        await withdrawActivityReview({
          path: { id: r.id },
          headers: command.headers(action, r.id, body),
          body,
          throwOnError: true,
        });
      }
    }
  } catch (e) {
    if (mounted && id.value === target) {
      if (isCsrfMismatch(e)) { await checkEditorSession(); return; }
      report(e);
      if (noAccess(e)) revokeEditor();
      if (Object.keys(fieldErrors.value).length) {
        await nextTick();
        // The fieldset becomes interactive when the request finishes.
        requestAnimationFrame(() => {
          if (!mounted || id.value !== target) return;
          document
            .querySelector<HTMLElement>(
              '.field-grid .invalid :is(input,textarea,button):not([disabled])',
            )
            ?.focus();
        });
      }
      if (e instanceof ApiError && !e.body) message.value = '写入结果尚未确认，可用相同内容重试';
    }
    return;
  } finally {
    busy.value = false;
  }
  command.confirmed();
  if (!mounted || id.value !== target) return;
  confirmation.value = {
    id: nextId,
    text: { save: '草稿已保存', submit: '已送审，内容已冻结', withdraw: '已撤回' }[action],
  };
  if (nextId !== target)
    await router.replace({ path: '/managed/' + nextId + '/edit', query: route.query, state: { savedDraftId: nextId } });
  else await load();
}
watch(
  id,
  () => {
    if (confirmation.value?.id !== id.value) confirmation.value = undefined;
    if (id.value && window.history.state?.savedDraftId === id.value) {
      confirmation.value = { id: id.value, text: '草稿已保存' };
      window.history.replaceState({ ...window.history.state, savedDraftId: null }, '');
    }
    accessDenied.value = false;
    savedNew.value = false;
    sessionNeedsCheck.value = false;
    imageRequest++;
    imageLoading.value = false;
    detail.value = undefined;
    base.value = {};
    form.value = {};
    reason.value = '';
    return load(false, props.snapshot);
  },
  { immediate: true },
);
const dirty = computed(
  () =>
    !!restore.value || Object.keys(exceptionEdits.value).length > 0 ||
    contactsChanged.value || recruitmentEdits.value.length > 0 ||
    fields.some(([k]) => form.value[k] !== base.value[k]),
);
watch([() => props.snapshot, busy, loading], ([snapshot]) => {
  if (
    !snapshot ||
    !detail.value ||
    busy.value ||
    loading.value ||
    snapshot.activity.version <= detail.value.activity.version
  )
    return;
  if (dirty.value) {
    conflict.value = true;
    message.value = '活动已更新，请刷新版本并复核修改';
  } else {
    void load(false, snapshot);
  }
});
</script>

<template>
  <FormLeaveGuard v-if="!accessDenied && (!id || detail)" :dirty="!savedNew && (dirty || imageLoading || !!reason.trim())"
    :submitting="busy && !savedNew" :changes-form="(to, from) => to.path !== from.path" />
  <RouterLink v-if="!id" class="back-link" to="/managed"
    ><UiIcon name="ArrowLeft" />返回活动管理</RouterLink
  >
  <div class="page-heading">
    <component :is="id ? 'h2' : 'h1'">{{ id ? '活动编辑与送审' : '新建活动' }}</component>
  </div>
  <p v-if="loading && !detail" role="status">正在读取…</p>
  <p v-if="confirmation?.id === id" role="status" class="notice">{{ confirmation.text }}</p>
  <p v-if="accessDenied" role="alert">当前账号无法编辑此活动</p>
  <p v-else-if="readError" role="alert">最新版本读取失败：{{ readError }}</p>
  <p v-if="message" role="status" class="notice">{{ message }}</p>
  <button v-if="conflict || (id && !detail && !loading)" @click="load(conflict)">
    <UiIcon name="Refresh" />刷新版本并复核
  </button>
  <template v-if="!accessDenied && (!id || detail)">
    <div v-if="detail" class="version-strip">
      <p>
        <span class="state-chip">工作版本 {{ detail.working_snapshot.revision }}</span>
        {{ detail.working_snapshot.content.location }} ·
        {{ revisionLabels[detail.working_snapshot.revision_state] }}
      </p>
      <p v-if="detail.published_snapshot">
        <span class="state-chip neutral">{{ detail.activity.status === 'archived' ? '归档版本' : '公开版本' }} {{ detail.published_snapshot.revision }}</span>
        {{ detail.published_snapshot.content.location }}
      </p>
      <p v-if="detail.current_review?.reason">
        版本 {{ detail.current_review.revision }} 处理意见　{{ detail.current_review.reason }}
      </p>
      <button
        v-if="
          detail.current_review &&
          ['rejected', 'withdrawn'].includes(detail.current_review.status) &&
          detail.current_review.revision !== detail.working_snapshot.revision &&
          !readonly
        "
        :disabled="dirty || busy || versionUnavailable || writesPaused || conflict"
        @click="restoreVersion(detail.current_review.snapshot.content)"
      >
        使用版本 {{ detail.current_review.revision }} 的内容重新编辑
      </button>
    </div>
    <p v-if="!readonly" class="editor-hint">填写标题即可保存草稿。送审时请补齐各组字段，选填项和二选一项已标注</p>
    <section v-for="key in unresolved" :key="key" class="notice recruitment-conflict" :aria-label="fieldLabel(key) + '版本冲突'">
      <strong>两人都修改了{{ fieldLabel(key) }}，请核对后选择</strong>
      <details><summary>对照本地与最新内容</summary>
        <dl><dt>本地修改</dt><dd>{{ conflictSummary(key, recruitment) }}</dd>
          <dt>最新版本</dt><dd>{{ conflictSummary(key, savedRecruitment) }}</dd></dl>
      </details>
      <div class="page-actions">
        <button :disabled="versionUnavailable" @click="resolveRecruitment(key, true)">采用最新内容</button>
        <button :disabled="versionUnavailable" @click="resolveRecruitment(key, false)">保留本地修改</button>
      </div>
    </section>
    <section v-if="Object.keys(displacedExceptions).length" class="notice recruitment-conflict" aria-label="周期例外版本冲突">
      <strong>周期例外已由其他人修改，已采用最新安排。请对照本地修改，重新填写需要保留的例外</strong>
      <dl><template v-for="(value, key) in displacedExceptions" :key="key">
        <dt>本地{{ fieldLabel(key) }}</dt><dd>{{ fieldValue(key, value) }}</dd>
      </template></dl>
    </section>
    <ul v-if="Object.keys(fieldErrors).length" class="error-summary" aria-label="待修正字段">
      <li v-for="(error, key) in fieldErrors" :key="key">
        {{ fieldLabel(key) }} · {{ error }}
      </li>
    </ul>
    <form id="activity-form" class="activity-form" :aria-busy="loading" @submit.prevent="run('save')">
      <fieldset class="form-section" v-for="group in fieldGroups" :key="group.title" :disabled="formDisabled">
        <legend>
          <UiIcon :name="group.icon" />{{ group.title }}
          <small v-if="group.icon === 'Calendar'">北京时间</small>
        </legend>
        <RecruitmentEditor v-if="group.icon === 'User'" v-model="recruitment" :disabled="formDisabled">
          <template #whole>
            <div class="field-grid quota-fields">
              <div v-for="[key,title] in group.fields.filter(([k]) => quotaField(k))" :key="key" class="field" :class="{invalid:fieldErrors[key]}">
                <label :for="'activity-' + key">{{ title }}</label>
                <input :id="'activity-' + key" v-model="form[key]" type="number" :min="key === 'capacity' ? 1 : 0"
                  step="1" :aria-invalid="!!fieldErrors[key]">
                <small v-if="fieldErrors[key]" role="alert">{{ fieldErrors[key] }}</small>
              </div>
            </div>
          </template>
        </RecruitmentEditor>
        <div class="field-grid">
          <div
            v-for="[key, title, type] in group.fields.filter(([k]) => !quotaField(k))"
            :key="key"
            class="field"
            :class="{ wide: type === 'textarea' || type === 'contacts', invalid: fieldErrors[key] }"
          >
            <label :for="type === 'contacts' ? 'activity-contact-0' : 'activity-' + key"
              ><span>{{ title }}</span
              ><small v-if="requirement(key)" class="requirement">{{ requirement(key) }}</small></label
            >
            <UiSelect
              v-if="type === 'campus'"
              :id="'activity-' + key"
              :label="title"
              v-model="form[key]"
              :disabled="formDisabled"
              :options="options"
            />
            <ActivityDateField
              v-else-if="type === 'date' || type === 'datetime-local'"
              :label="title"
              v-model="form[key]"
              :with-time="type === 'datetime-local'"
              :disabled="formDisabled"
            />
            <template v-else-if="type === 'contacts'">
              <div v-for="(_, index) in contactRows" :key="index" class="contact-row">
                <input
                  :id="'activity-contact-' + index"
                  v-model="contactRows[index]"
                  :aria-label="'联系方式 ' + (index + 1)"
                  :aria-invalid="!!fieldErrors.contacts"
                  :aria-describedby="fieldErrors.contacts ? 'error-contacts' : undefined"
                  autocomplete="off"
                />
                <button
                  v-if="!readonly && contactRows.length > 1"
                  type="button"
                  class="quiet"
                  :aria-label="'删除联系方式 ' + (index + 1)"
                  @click="changeContactRows(index)"
                >
                  删除
                </button>
              </div>
              <button
                v-if="!readonly"
                class="add-contact"
                type="button"
                @click="changeContactRows()"
              >
                新增联系方式
              </button>
            </template>
            <template v-else-if="type === 'qr'">
              <img
                v-if="form[key]"
                class="group-qr"
                :src="
                  form[key].startsWith('data:')
                    ? form[key]
                    : '/api/v1/activity-group-images/' + form[key]
                "
                alt="入群二维码预览"
              />
              <label v-if="!readonly" class="upload-qr">
                <UiIcon name="Document" />{{ form[key] ? '更换二维码' : '上传二维码' }}
                <input
                  class="sr-only"
                  :id="'activity-' + key"
                  type="file"
                  accept="image/png,image/jpeg"
                  :aria-label="title"
                  @change="selectImage"
                />
              </label>
              <small class="hint">PNG 或 JPEG，最多 5 MB。可与入群文字同时提供</small>
              <button
                v-if="form[key] && !readonly"
                type="button"
                class="quiet"
                @click="form[key] = ''"
              >
                移除二维码
              </button>
            </template>
            <textarea
              v-else-if="type === 'textarea'"
              :id="'activity-' + key"
              v-model="form[key]"
              rows="2"
              :aria-label="title"
              :aria-invalid="!!fieldErrors[key]"
              :aria-describedby="fieldErrors[key] ? 'error-' + key : undefined"
            />
            <input
              v-else
              :id="'activity-' + key"
              v-model="form[key]"
              :type="type || 'text'"
              :placeholder="
                key === 'group_join_instructions' ? '填写群号或入群说明，也可上传二维码' : undefined
              "
              :aria-label="title"
              :aria-invalid="!!fieldErrors[key]"
              :aria-describedby="fieldErrors[key] ? 'error-' + key : undefined"
            />
            <small v-if="fieldErrors[key]" :id="'error-' + key" role="alert">{{
              fieldErrors[key]
            }}</small>
          </div>
        </div>
        <WeeklyExceptions v-if="group.icon === 'Calendar' && weekly" :schedule="weekly" :disabled="formDisabled" @change="editExceptions" />
      </fieldset>
    </form>
    <div class="editor-actions">
      <p v-if="dirty && id">请先保存修改，再提交审核</p>
      <div class="page-actions">
        <button
          type="submit"
          form="activity-form"
          :class="{ primary: !detail || dirty }"
          :disabled="
            formDisabled || imageLoading || writesPaused || conflict || unresolved.length > 0 || (!!id && !dirty)
          "
        >
          <UiIcon name="Document" />保存草稿
        </button>
        <button
          v-if="detail && !readonly && detail.working_snapshot.revision_state === 'draft'"
          class="primary"
          :disabled="writesPaused || busy || versionUnavailable || dirty || conflict || unresolved.length > 0"
          @click="run('submit')"
        >
          <UiIcon name="Position" />提交审核
        </button>
      </div>
    </div>
    <div v-if="pending && detail?.current_review" class="withdraw">
      <label>撤回原因 <input v-model="reason" /></label>
      <button :disabled="withdrawDisabled" @click="withdrawDialog?.showModal()">撤回送审</button>
      <ConfirmAction ref="withdrawDialog" :key="detail.current_review.id + '/' + detail.current_review.version"
        title="撤回送审" confirm-label="确认撤回" busy-label="正在撤回…"
        :description="`确定撤回「${detail.current_review.snapshot.content.title}」的送审版本 ${detail.current_review.revision}？${detail.published_snapshot ? '已发布版本继续对学生可见。' : '活动将回到草稿，可修改后重新送审。'}`"
        :busy="busy" :disabled="withdrawDisabled" @confirm="confirmWithdraw">
        <p>撤回原因 · {{ reason }}</p>
      </ConfirmAction>
    </div>
    <ActivityHistory v-if="detail" :id="detail.activity.id" :key="detail.activity.id + detail.activity.version" @denied="revokeEditor" />
  </template>
</template>
<style scoped>
.contact-row {
  display: flex;
  gap: 8px;
  align-items: center;
  max-width: 36rem;
}
.contact-row input {
  flex: 1;
  min-width: 0;
}
.add-contact {
  justify-self: start;
}

.recruitment-conflict dd { white-space: pre-line; }
.quota-fields { width: 100%; }
.version-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  background: var(--surface);
  border-radius: var(--radius);
  padding: 10px 14px;
  margin-bottom: 20px;
}
.version-strip p {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin: 4px 0;
  font-size: 14px;
}
.activity-form,
.editor-actions,
.editor-hint,
.error-summary {
  max-width: 64rem;
}
.field .upload-qr {
  justify-self: start;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--field-line);
  border-radius: 6px;
  min-height: 42px;
  padding: 0 14px;
  color: var(--brand);
  cursor: pointer;
}
.upload-qr:focus-within {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}
.field .quiet {
  justify-self: start;
}
.activity-form fieldset {
  border: 0;
  border-top: 1px solid var(--line);
  padding: 12px 0 22px;
  margin: 0;
  min-width: 0;
}
legend {
  font-size: 16px;
  font-weight: 650;
  padding: 0 12px 0 0;
}
legend .ui-icon {
  color: var(--brand);
  margin-right: 7px;
}
legend small {
  color: var(--muted);
  font-size: 12px;
  font-weight: 450;
}
.field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 20px;
}
.field-grid .field {
  display: grid;
  align-content: start;
  min-width: 0;
  gap: 5px;
  font-size: 14px;
}
.field-grid .wide {
  grid-column: 1 / -1;
}
.field-grid small {
  color: var(--danger);
}
.field label {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.field-grid .requirement,
.field-grid .hint,
.editor-hint {
  color: var(--muted);
  font-size: 12px;
  font-weight: 400;
}
.field-grid .group-qr {
  width: 150px;
  max-width: 100%;
  height: auto;
}
.field-grid input[type='file'] {
  max-width: 100%;
  font-size: 13px;
}
.error-summary {
  color: var(--danger);
  font-size: 14px;
}
.field-grid [aria-invalid='true'] {
  border-color: var(--danger);
}
.editor-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 10px 18px;
  border-top: 1px solid var(--line);
  padding-block: 16px;
}
.editor-actions p {
  color: var(--muted);
  font-size: 13px;
  margin: 0;
}
.withdraw {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
@media (max-width: 700px) {
  .field-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
