<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { computed, onScopeDispose, ref } from 'vue';
import { ApiError, createCommand, publishSanitisedIncidentEvidence, type Incident } from '@hongyan/contracts';
import DiscardFormButton from './DiscardFormButton.vue';
import EvidenceUpload from './EvidenceUpload.vue';
import { evidenceOptions } from './files';
import UiSelect from './UiSelect.vue';
import { message, noAccess } from './usePageRead';

const props = defineProps<{ incident: Incident }>();
const emit = defineEmits<{ done: []; cancel: []; refresh: [message: string] }>();
const sources = evidenceOptions(props.incident.evidence_file_ids, props.incident.evidence_files, '异常原件');
const source = ref(sources[0]?.value ?? ''), files = ref([...(props.incident.student_visible_file_ids ?? [])]);
const note = ref(''), busy = ref(false), uploading = ref(false), error = ref('');
const dirty = computed(() => {
  const original = props.incident.student_visible_file_ids ?? [];
  return !!note.value || uploading.value || source.value !== (sources[0]?.value ?? '')
    || files.value.length !== original.length || files.value.some(id => !original.includes(id));
});
const command = createCommand();
let live = true;
onScopeDispose(() => { live = false; });

async function publish() {
  if (!note.value.trim() || busy.value || uploading.value) return;
  const body = { expected_version: props.incident.version, student_visible_file_ids: files.value, reason: note.value.trim() };
  busy.value = true;
  error.value = '';
  try {
    await publishSanitisedIncidentEvidence({ path: { id: props.incident.id }, body, throwOnError: true,
      headers: command.headers('publish_sanitised_incident_evidence', props.incident.id, body) });
    if (live) emit('done');
  } catch (reason) {
    if (!live) return;
    error.value = message(reason);
    if (noAccess(reason) || reason instanceof ApiError && reason.status === 409) emit('refresh', error.value);
  } finally { if (live) busy.value = false; }
}
</script>

<template>
  <form class="publication" @submit.prevent="publish">
    <fieldset :disabled="busy">
      <legend>设置本人可见材料</legend>
      <label v-if="sources.length" class="source">对应异常原件
        <UiSelect v-model="source" label="对应异常原件" :options="sources" :disabled="busy || uploading" wrap-label />
      </label>
      <EvidenceUpload v-if="sources.length || files.length" v-model="files" purpose="redacted_evidence"
        :target-id="incident.id" :activity-id="incident.activity_id" :source-file-id="source" :files="incident.student_visible_files"
        label="已遮蔽的副本" :disabled="busy" @pending="uploading = $event" @denied="emit('refresh', '请重新核对材料权限')" />
      <p v-if="!files.length">当前清单为空，保存后本人将只看到材料说明</p>
      <label>材料说明（向本人展示）
        <textarea v-model="note" rows="2" :maxlength="maxLength.student_evidence_publication.reason" required
          placeholder="说明展示或不展示材料的原因，请隐去其他人的身份信息" />
      </label>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="page-actions">
        <button class="primary" type="submit" :disabled="busy || uploading || !note.trim()">保存展示范围</button>
        <DiscardFormButton :dirty="dirty" :disabled="busy" @discard="emit('cancel')" />
      </div>
    </fieldset>
  </form>
</template>

<style scoped>
.publication fieldset { min-width: 0; border: 1px solid var(--line); padding: 12px; display: grid; gap: 12px; }
.publication label { display: grid; gap: 6px; }
.source { --select-width: min(32rem, 100%); }
.publication p { margin: 0; }
</style>
