<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { downloadBlob, downloadFilename } from '@hongyan/ui/files';
import { computed, onScopeDispose, ref, watch } from 'vue';
import {
  ApiError,
  createCommand,
  createExport,
  downloadExport,
  getExport,
  isCsrfMismatch,
  type ExportInput,
  type ExportJob,
} from '@hongyan/contracts';
import { useFormSession } from './formSession';
import { useJobPoll } from './useJobPoll';
import { message, noAccess } from './usePageRead';

const props = defineProps<{
  input: ExportInput;
  disabled?: boolean;
  createLabel?: string;
  downloadLabel?: string;
}>();
const emit = defineEmits<{ recheck: [] }>();
const job = ref<ExportJob>(), busy = ref(false), error = ref('');
const command = createCommand();
const { recover } = useFormSession();
const pending = computed(() => job.value?.status === 'pending' || job.value?.status === 'running');
let active = true;
let serial = 0;
onScopeDispose(() => { active = false; });
watch(() => JSON.stringify(props.input), () => {
  serial++;
  command.confirmed();
  job.value = undefined;
  error.value = '';
  busy.value = false;
});

const labels = computed(() => {
  const fallback = {
    create: '导出筛选结果',
    download: '下载时长文件',
    failed: '生成时长文件失败',
    name: '志愿时长.xlsx',
  };
  const byType = props.input.type === 'activity_roster'
    ? { create: '导出名单', download: '下载名单文件', failed: '生成名单文件失败', name: '报名名单.xlsx' }
    : props.input.type === 'notice_receipts'
      ? { create: '导出回执', download: '下载回执文件', failed: '生成回执文件失败', name: '通知回执.xlsx' }
      : props.input.type === 'admin_students'
        ? { create: '批量导出', download: '下载学生档案', failed: '生成学生档案失败', name: '学生档案.xlsx' }
        : fallback;
  return {
    ...byType,
    ...(props.createLabel && { create: props.createLabel }),
    ...(props.downloadLabel && { download: props.downloadLabel }),
  };
});
function report(reason: unknown) {
  error.value = message(reason);
  if (noAccess(reason)) {
    job.value = undefined;
    emit('recheck');
  }
}
async function start() {
  if (busy.value || props.disabled || pending.value) return;
  const body = { ...props.input };
  const current = ++serial;
  busy.value = true; error.value = ''; job.value = undefined;
  try {
    const { data } = await createExport({ body, throwOnError: true, headers: command.headers('create_export', body.type, body) });
    if (active && current === serial) {
      command.confirmed();
      job.value = data.data;
    }
  } catch (reason) {
    if (!active || current !== serial) return;
    if (!isCsrfMismatch(reason)) return report(reason);
    const state = await recover();
    if (!active || current !== serial || state === 'changed') return;
    error.value = state === 'ready' ? '会话已更新，请核对导出范围后重试' : '暂时无法核验会话，请稍后重试';
    if (state === 'ready') emit('recheck');
  } finally { if (active && current === serial) busy.value = false; }
}
async function readStatus(signal?: AbortSignal) {
  if (!job.value) return false;
  const id = job.value.id, current = serial;
  try {
    const { data } = await getExport({ path: { id }, signal, throwOnError: true });
    if (!signal?.aborted && active && current === serial && job.value?.id === id) { job.value = data.data; error.value = ''; }
    return true;
  } catch (reason) {
    if (!signal?.aborted && active && current === serial && job.value?.id === id) report(reason);
    return false;
  }
}
const pollNow = useJobPoll(() => !props.disabled && pending.value ? job.value?.id : undefined,
  1200, (_id, signal) => readStatus(signal));
async function download() {
  if (!job.value || job.value.status !== 'ready' || busy.value || props.disabled) return;
  busy.value = true; error.value = '';
  const current = serial;
  try {
    const { data, response } = await downloadExport({ path: { id: job.value.id }, parseAs: 'blob', throwOnError: true });
    if (!active || current !== serial || props.disabled) return;
    downloadBlob(data, downloadFilename(response.headers, labels.value.name));
  } catch (reason) {
    if (!active || current !== serial) return;
    if (reason instanceof ApiError && reason.status === 409) {
      await readStatus();
      if (!active || current !== serial || job.value?.status !== 'ready') return;
    }
    report(reason);
  }
  finally { if (active && current === serial) busy.value = false; }
}
</script>
<template>
  <div class="page-actions">
    <button :disabled="disabled || busy || pending" @click="start">
      {{ labels.create }}
    </button>
    <span v-if="pending" role="status">正在生成文件…</span>
    <template v-if="job?.status === 'ready'">
      <button :disabled="disabled || busy" @click="download">{{ labels.download }}</button>
      <span v-if="job.expires_at" class="meta-line">{{ localDateTime(job.expires_at) }} 到期</span>
    </template>
    <span v-if="job?.status === 'expired'">文件已过期，请重新导出</span>
    <span v-if="job?.status === 'failed'" role="alert">{{ job.error_message ?? labels.failed }}</span>
    <p v-if="error" role="alert">{{ error }}
      <button v-if="pending" :disabled="disabled" @click="pollNow">重查生成状态</button>
    </p>
  </div>
</template>