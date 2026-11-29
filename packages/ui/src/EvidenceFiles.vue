<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue';
import { downloadEvidence, type FileResource } from '@hongyan/contracts';
import { downloadBlob, downloadFilename, evidenceOptions } from './files';
import { message, noAccess } from './usePageRead';

const props = defineProps<{ ids?: string[]; files?: FileResource[]; label: string; removable?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ remove: [id: string]; denied: [] }>();
const downloading = ref(''), error = ref('');
const controller = new AbortController();
onScopeDispose(() => controller.abort());
const options = computed(() => evidenceOptions(props.ids, props.files, props.label));
async function download(id: string, name: string) {
  if (downloading.value || props.disabled) return;
  downloading.value = id;
  error.value = '';
  try {
    const { data, response } = await downloadEvidence({ path: { id }, signal: controller.signal,
      parseAs: 'blob', throwOnError: true, cache: 'no-store' });
    if (!controller.signal.aborted && props.ids?.includes(id)) {
      downloadBlob(data, downloadFilename(response.headers, name));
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
  <div v-if="options.length" class="evidence-files">
    <ul :aria-label="label">
      <li v-for="{ value: id, label: name } in options" :key="id">
        <button type="button" class="compact" :disabled="disabled || !!downloading" @click="download(id, name)">
          {{ downloading === id ? '正在下载' : '下载' }} {{ name }}
        </button>
        <button v-if="removable" type="button" class="compact" :disabled="disabled"
          :aria-label="'移除 ' + name" @click="emit('remove', id)">移除</button>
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
