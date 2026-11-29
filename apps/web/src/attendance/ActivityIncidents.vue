<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue';
import { useRoute } from 'vue-router';
import { createCommand, reportIncident, type IncidentInput } from '@hongyan/contracts';
import EvidenceUpload from '@hongyan/ui/EvidenceUpload.vue';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import { beijingISO } from '@hongyan/ui/activityDisplay';
import { message, noAccess } from '@hongyan/ui/usePageRead';
import AttendanceRoster from './AttendanceRoster.vue';

const props = defineProps<{ writesPaused: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const activityId = String(useRoute().params.id);
const list = ref<InstanceType<typeof HourIncidents>>();
const editing = ref(false), selected = ref<string[]>([]), occurred = ref(''), facts = ref('');
const evidence = ref<string[]>([]), uploading = ref(false), saving = ref(false);
const error = ref(''), savedId = ref('');
const paused = computed(() => props.writesPaused || saving.value);
const command = createCommand();
let active = true;
onScopeDispose(() => { active = false; });

function start() {
  selected.value = [];
  occurred.value = '';
  facts.value = '';
  evidence.value = [];
  uploading.value = false;
  savedId.value = '';
  error.value = '';
  command.confirmed();
  editing.value = true;
}
function denied() {
  editing.value = false;
  savedId.value = '';
  emit('denied');
}
async function submit() {
  if (paused.value || uploading.value || !selected.value[0] || !occurred.value || !facts.value.trim()) return;
  const body: IncidentInput = {
    student_id: selected.value[0], occurred_at: beijingISO(occurred.value), facts: facts.value.trim(),
    evidence_file_ids: evidence.value,
  };
  error.value = '';
  saving.value = true;
  try {
    const { data } = await reportIncident({ path: { id: activityId }, body, throwOnError: true,
      headers: command.headers('report_incident', activityId, body) });
    if (!active) return;
    command.confirmed();
    savedId.value = data.data.id;
    editing.value = false;
    await list.value?.firstPage();
  } catch (reason) {
    if (!active) return;
    error.value = message(reason);
    if (noAccess(reason)) emit('denied');
  } finally { if (active) saving.value = false; }
}
</script>
<template>
  <section class="reading-area">
    <header class="page-heading inline-actions">
      <h2>异常记录</h2>
      <button v-if="!editing" class="primary" :disabled="writesPaused" @click="start">上报待核实事实</button>
    </header>
    <form v-if="editing" class="incident-report" @submit.prevent="submit">
      <fieldset :disabled="paused">
        <legend>上报待核实事实</legend>
        <fieldset class="incident-people">
          <legend>本活动人员</legend>
          <AttendanceRoster v-model="selected" :activity-id="activityId" for-incident @denied="denied" />
        </fieldset>
        <label>发生时间（北京时间）<input v-model="occurred" type="datetime-local" required /></label>
        <label>事实说明<textarea v-model="facts" rows="4" maxlength="6000" required /></label>
        <EvidenceUpload v-model="evidence" purpose="incident_evidence"
          :activity-id="activityId" :disabled="paused" @pending="uploading = $event" @denied="denied" />
        <div class="page-actions">
          <button type="submit" class="primary" :disabled="uploading || !selected.length || !occurred || !facts.trim()">提交上报</button>
          <button type="button" :disabled="uploading" @click="editing = false">取消</button>
        </div>
        <p v-if="error" role="alert">{{ error }}</p>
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
