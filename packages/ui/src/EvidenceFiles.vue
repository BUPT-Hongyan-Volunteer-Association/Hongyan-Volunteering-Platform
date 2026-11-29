<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { downloadEvidence, type FileResource } from '@hongyan/contracts';
import { downloadBlob } from './files';
import { message, noAccess } from './usePageRead';

const props = defineProps<{ ids?: string[]; files?: FileResource[]; label: string; removable?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ remove: [id: string]; denied: [] }>();
const downloading = ref(''), error = ref('');
const controller = new AbortController();
onScopeDispose(() => controller.abort());
function filename(id: string, index: number) {
  return props.files?.find(file => file.id === id)?.name ?? props.label + ' ' + (index + 1);
}
async function download(id: string, index: number) {
  if (downloading.value || props.disabled) return;
  downloading.value = id;
  error.value = '';
  try {
    const { data, response } = await downloadEvidence({ path: { id }, signal: controller.signal,
      parseAs: 'blob', throwOnError: true, cache: 'no-store' });
    if (!controller.signal.aborted && props.ids?.includes(id)) {
      const encoded = response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      downloadBlob(data, encoded ? decodeURIComponent(encoded) : filename(id, index));
    }
  } catch (reason) {
    if (!controller.signal.aborted) {
      error.value = message(reason);
      if (noAccess(reason)) emit('denied');
    }
  } finally { downloading.value = ''; }
}
</script>

<template>
  <div v-if="ids?.length" class="evidence-files">
    <ul :aria-label="label">
      <li v-for="(id, index) in ids" :key="id">
        <button type="button" class="compact" :disabled="disabled || !!downloading" @click="download(id, index)">
          {{ downloading === id ? '正在下载' : '下载' }} {{ filename(id, index) }}
        </button>
        <button v-if="removable" type="button" class="compact" :disabled="disabled"
          :aria-label="'移除 ' + filename(id, index)" @click="emit('remove', id)">移除</button>
      </li>
    </ul>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.evidence-files ul { margin: 6px 0; padding: 0; list-style: none; }
.evidence-files li { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-block: 4px; }
.evidence-files button { white-space: normal; overflow-wrap: anywhere; max-width: 100%; }
</style>
