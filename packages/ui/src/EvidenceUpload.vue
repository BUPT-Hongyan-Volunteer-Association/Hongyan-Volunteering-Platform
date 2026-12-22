<script setup lang="ts">
import { maxFileBytes } from '@hongyan/contracts/uploads';
import { onScopeDispose, ref, watch } from 'vue';
import { createCommand, uploadEvidence, type FileResource, type UploadEvidenceData } from '@hongyan/contracts';
import ConfirmAction from './ConfirmAction.vue';
import EvidenceFiles from './EvidenceFiles.vue';
import { canRetryUpload, fileLimit, uploadSignature } from './files';
import { message, noAccess } from './usePageRead';

const ids = defineModel<string[]>({ required: true });
const props = defineProps<{
  purpose: UploadEvidenceData['body']['purpose']; activityId?: string; targetId?: string; sourceFileId?: string;
  label?: string; files?: FileResource[]; disabled?: boolean;
}>();
const emit = defineEmits<{ pending: [value: boolean]; denied: [reason?: unknown] }>();
const uploaded = ref<FileResource[]>([]), pending = ref<File>(), busy = ref(false), error = ref('');
const retryable = ref(false);
const discardFile = ref<InstanceType<typeof ConfirmAction>>();
const command = createCommand();
let active: AbortController | undefined;
function clearPending() {
  active?.abort();
  busy.value = false;
  pending.value = undefined;
  error.value = '';
  command.confirmed();
  emit('pending', false);
}
onScopeDispose(clearPending);
watch(() => [props.purpose, props.activityId, props.targetId], () => {
  clearPending();
  uploaded.value = [];
  ids.value = [];
}, { flush: 'sync' });
watch(() => props.sourceFileId, clearPending, { flush: 'sync' });

async function upload() {
  const file = pending.value;
  if (!file || busy.value || props.disabled) return;
  retryable.value = false;
  if (!/\.(pdf|png|jpe?g|xlsx)$/i.test(file.name) || file.size > maxFileBytes) {
    error.value = '请选择不超过 ' + fileLimit + ' 的 PDF、PNG、JPG 或 XLSX 文件';
    return;
  }
  const current = new AbortController();
  active = current;
  busy.value = true; error.value = '';
  const body = { file, purpose: props.purpose, activity_id: props.activityId || undefined,
    target_id: props.targetId, source_file_id: props.sourceFileId };
  try {
    const signature = await uploadSignature(body);
    if (current.signal.aborted) return;
    const { data } = await uploadEvidence({ body, signal: current.signal, throwOnError: true,
      headers: command.headers('upload_evidence', body.target_id ?? body.activity_id ?? '', signature) });
    if (current.signal.aborted) return;
    const saved = data.data;
    uploaded.value.push(saved);
    if (!ids.value.includes(saved.id)) ids.value = [...ids.value, saved.id];
    clearPending();
  } catch (reason) {
    if (!current.signal.aborted) {
      error.value = message(reason);
      retryable.value = canRetryUpload(reason);
      if (noAccess(reason)) emit('denied', reason);
    }
  } finally { if (!current.signal.aborted) busy.value = false; }
}
function choose(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0];
  input.value = '';
  if (!file) return;
  pending.value = file;
  emit('pending', true);
  void upload();
}
</script>

<template>
  <div class="evidence-upload">
    <label>{{ label ?? '依据附件（选填）' }}
      <input type="file" accept=".pdf,.png,.jpg,.jpeg,.xlsx" :disabled="disabled || busy" @change="choose" />
    </label>
    <small>PDF、PNG、JPG 或 XLSX，每份最多 {{ fileLimit }}</small>
    <p v-if="busy" role="status">正在上传 {{ pending?.name }}</p>
    <p v-if="error" role="alert">
      {{ pending?.name }} · {{ error }}
      <button v-if="retryable" type="button" class="compact" :disabled="disabled" @click="upload">重试上传</button>
      <button type="button" class="compact" :disabled="disabled" @click="discardFile?.showModal()">取消此文件</button>
    </p>
    <ConfirmAction v-if="pending && error" ref="discardFile" title="取消此文件"
      :description="`确定取消「${pending.name}」？如需重新上传，请再次选择文件。`"
      dismiss-label="保留文件" confirm-label="确认取消文件" :disabled="disabled || busy" @confirm="clearPending" />
    <EvidenceFiles :ids="ids" :files="[...(files ?? []), ...uploaded]" :label="label ?? '依据附件'" removable
      :disabled="disabled || busy" @remove="id => ids = ids.filter(item => item !== id)" @denied="emit('denied')" />
  </div>
</template>

<style scoped>
.evidence-upload { max-width: 100%; }
.evidence-upload label { display: grid; gap: 6px; }
.evidence-upload input { max-width: 100%; }
.evidence-upload small { color: var(--muted); }
</style>
