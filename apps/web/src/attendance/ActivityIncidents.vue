<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue';
import { useRoute } from 'vue-router';
import { createCommand, reportIncident, type IncidentInput } from '@hongyan/contracts';
import EvidenceUpload from '@hongyan/ui/EvidenceUpload.vue';
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import { beijingISO } from '@hongyan/ui/activityDisplay';
import { message, noAccess } from '@hongyan/ui/usePageRead';
import AttendanceRoster from './AttendanceRoster.vue';

const props = defineProps<{ writesPaused: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const activityId = String(useRoute().params.id);
const list = ref<InstanceType<typeof HourIncidents>>();
type ReportForm = { students: string[]; occurred: string; facts: string; evidence: string[]; error: string };
const form = ref<ReportForm>();
const uploading = ref(false), saving = ref(false), savedId = ref('');
const paused = computed(() => props.writesPaused || saving.value);
const dirty = computed(() => !!form.value && !!(form.value.students.length || form.value.occurred ||
  form.value.facts || form.value.evidence.length || uploading.value));
const canSubmit = computed(() => !paused.value && !uploading.value && !!form.value?.students.length
  && !!form.value.occurred && !!form.value.facts.trim());
const command = createCommand();
onScopeDispose(() => { form.value = undefined; });

function start() {
  form.value = { students: [], occurred: '', facts: '', evidence: [], error: '' };
  savedId.value = '';
  command.confirmed();
}
function denied() {
  form.value = undefined;
  savedId.value = '';
  emit('denied');
}
async function submit(draft: ReportForm) {
  if (!canSubmit.value) return;
  const body: IncidentInput = {
    student_id: draft.students[0], occurred_at: beijingISO(draft.occurred), facts: draft.facts.trim(),
    evidence_file_ids: draft.evidence,
  };
  draft.error = '';
  saving.value = true;
  try {
    const { data } = await reportIncident({ path: { id: activityId }, body, throwOnError: true,
      headers: command.headers('report_incident', activityId, body) });
    if (form.value !== draft) return;
    command.confirmed();
    savedId.value = data.data.id;
    form.value = undefined;
    await list.value?.firstPage();
  } catch (reason) {
    if (form.value !== draft) return;
    draft.error = message(reason);
    if (noAccess(reason)) emit('denied');
  } finally { saving.value = false; }
}
</script>
<template>
  <section class="reading-area">
    <header class="page-heading inline-actions">
      <h2>异常记录</h2>
      <button v-if="!form" class="primary" :disabled="writesPaused" @click="start">上报待核实事实</button>
    </header>
    <form v-if="form" class="incident-report" @submit.prevent="submit(form)">
      <fieldset :disabled="paused">
        <legend>上报待核实事实</legend>
        <fieldset class="incident-people">
          <legend>本活动人员</legend>
          <AttendanceRoster v-model="form.students" :activity-id="activityId" purpose="incident" @denied="denied" />
        </fieldset>
        <label>发生时间（北京时间）<input v-model="form.occurred" type="datetime-local" required /></label>
        <label>事实说明<textarea v-model="form.facts" rows="4" maxlength="6000" required /></label>
        <EvidenceUpload v-model="form.evidence" purpose="incident_evidence"
          :activity-id="activityId" :disabled="paused" @pending="uploading = $event" @denied="denied" />
        <div class="page-actions">
          <button type="submit" class="primary" :disabled="!canSubmit">提交上报</button>
          <DiscardFormButton :dirty="dirty" :disabled="paused || uploading" @discard="form = undefined" />
        </div>
        <p v-if="form.error" role="alert">{{ form.error }}</p>
      </fieldset>
    </form>
    <p v-if="savedId" class="notice" role="status">已上报，编号 {{ savedId }}</p>
    <HourIncidents ref="list" mode="organizer" @denied="denied" />
  </section>
</template>
<style scoped>
.incident-report > fieldset { min-width: 0; padding: 16px; margin: 0; border: 1px solid var(--line); }
.incident-report legend { font-weight: 600; }
.incident-people { min-width: 0; border: 0; padding: 0; }
.incident-report fieldset > label { display: grid; gap: 6px; margin-block: 16px; }
.incident-report input[type=datetime-local] { width: min(100%, 18rem); }
.notice { overflow-wrap: anywhere; }
</style>
