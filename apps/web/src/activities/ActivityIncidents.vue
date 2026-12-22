<script setup lang="ts">
import { maxLength, studentNumber } from '@hongyan/contracts/fields';
import { computed, inject, onScopeDispose, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { ApiError, createCommand, reportIncident, editIncident, withdrawIncident, type Incident,
  type IncidentKind, type IncidentPerson } from '@hongyan/contracts';
import ActivityDateField from '@hongyan/ui/ActivityDateField.vue';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import EvidenceUpload from '@hongyan/ui/EvidenceUpload.vue';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import { incidentKinds } from '@hongyan/ui/hourDisplay';
import { message, noAccess } from '@hongyan/ui/usePageRead';
import { peopleHandoff } from '../registrations/people-handoff';
import ActivityPeoplePicker from '../registrations/ActivityPeoplePicker.vue';

const props = defineProps<{ writesPaused: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const activityId = String(useRoute().params.id);
const carried = ref(inject(peopleHandoff)?.take('incidents'));
const visibleForm = ref(!!carried.value), editing = ref<Incident>();
const selected = ref(carried.value?.people ?? []);
const identity = () => ({ key: crypto.randomUUID(), student_no: '', student_name: '' });
const identities = ref([identity()]);
const filterDay = ref('');
const serviceDate = ref(''), reason = ref(''), status = ref<IncidentKind>('late');
const files = ref<Record<string, string[]>>({}), pending = ref<Record<string, boolean>>({});
const list = ref<InstanceType<typeof HourIncidents>>(), withdrawDialog = ref<InstanceType<typeof ConfirmAction>>();
const options = Object.entries(incidentKinds).map(([value,label]) => ({ value, label }));
const saving = ref(false), stale = ref(false), writeError = ref(''), notice = ref('');
const locked = computed(() => saving.value || props.writesPaused || stale.value);
const people = computed<{key: string; label: string; identity: IncidentPerson}[]>(() => status.value === 'unregistered_participation'
  ? identities.value.filter(p => p.student_name.trim() && p.student_no).map(p => ({ key: p.key + p.student_no + p.student_name, label: p.student_name + ' · ' + p.student_no,
    identity: { student_no: p.student_no, student_name: p.student_name.trim() } }))
  : selected.value.map(p => ({
    key: p.student_id, label: p.student_name + ' · ' + p.student_no, identity: { student_id: p.student_id },
  })));
const uploading = computed(() => people.value.some(p => pending.value[p.key]));
const dirty = computed(() => {
  const row = editing.value;
  if (row) return serviceDate.value !== row.service_date || reason.value !== row.facts || status.value !== (row.kind ?? 'other');
  return Boolean(selected.value.length || serviceDate.value !== filterDay.value || reason.value || status.value !== 'late' ||
    identities.value.some(p => p.student_name || p.student_no) || uploading.value);
});
const command = createCommand();
let mounted = true;
onScopeDispose(() => { mounted = false; });
watch(() => status.value === 'unregistered_participation', () => {
  carried.value = undefined;
  selected.value = [];
  files.value = {};
  pending.value = {};
});
watch(selected, (next, previous) => {
  const kept = new Set(next.map(p => p.student_id));
  for (const { student_id } of previous) if (!kept.has(student_id)) {
    delete files.value[student_id];
    delete pending.value[student_id];
  }
});
const accessDenied = ref(false);
function denied() {
  accessDenied.value = true;
  closeForm();
  notice.value = '';
  emit('denied');
}
function closeForm() {
  visibleForm.value = false;
  editing.value = undefined;
  selected.value = [];
  carried.value = undefined;
  if (stale.value) void list.value?.firstPage();
}
function openForm(row?: Incident) {
  editing.value = row;
  selected.value = []; identities.value = [identity()]; files.value = {}; pending.value = {};
  serviceDate.value = row?.service_date ?? filterDay.value;
  status.value = row ? row.kind ?? 'other' : 'late'; reason.value = row?.facts ?? '';
  stale.value = false; notice.value = ''; writeError.value = ''; visibleForm.value = true;
  command.confirmed();
}
async function save(withdraw = false) {
  if (locked.value || uploading.value) return;
  const row = editing.value;
  const fields = { service_date: serviceDate.value, kind: status.value, facts: reason.value.trim() };
  saving.value = true; writeError.value = '';
  try {
    if (row) {
      const path = { id: activityId, incident_id: row.id };
      const version = { expected_version: row.version };
      if (withdraw) await withdrawIncident({ path, body: version, headers: command.headers('withdraw_incident', row.id, version), throwOnError: true });
      else {
        const body = { ...fields, ...version };
        await editIncident({ path, body, headers: command.headers('edit_incident', row.id, body), throwOnError: true });
      }
      notice.value = withdraw ? '登记已撤回' : '登记已更正';
    } else {
      const body = { ...fields, people: people.value.map(p => ({ ...p.identity, evidence_file_ids: files.value[p.key] ?? [] })) };
      const { data } = await reportIncident({ path: { id: activityId }, body, headers: command.headers('report_incident', activityId, body), throwOnError: true });
      notice.value = '已登记 ' + data.data.length + ' 条，待后台审核';
    }
    command.confirmed();
    if (mounted) {
      closeForm();
      if (filterDay.value && filterDay.value !== fields.service_date) filterDay.value = fields.service_date;
      else await list.value?.firstPage();
    }
  } catch (e) {
    if (!mounted) return;
    writeError.value = message(e);
    if (noAccess(e)) denied();
    stale.value = e instanceof ApiError && e.status === 409;
  } finally { saving.value = false; }
}
</script>
<template>
  <p v-if="accessDenied" role="alert">
    异常登记访问权限已变化。
    <button type="button" :disabled="writesPaused" @click="accessDenied = false">重新读取</button>
  </p>
  <section v-else class="reading-area">
    <header class="page-heading inline-actions"><h2>异常登记</h2>
      <button v-if="!visibleForm" class="primary" :disabled="writesPaused" @click="openForm()">登记异常</button>
    </header>
    <form v-if="visibleForm" class="attendance-form" @submit.prevent="save()">
      <h3>{{ editing ? '修改记录' : '登记异常' }}</h3>
      <p v-if="editing">{{ editing.student_name }} · {{ editing.student_no }} · {{ editing.service_date }}</p>
      <fieldset :disabled="locked">
        <div class="date-and-status">
          <div class="date-field">记录日期（必填）
            <ActivityDateField label="记录日期（必填）" v-model="serviceDate" :disabled="locked" />
          </div>
          <label v-if="editing?.kind !== 'unregistered_participation'">异常类型
            <UiSelect label="异常类型" v-model="status" :disabled="locked"
              :options="editing ? options.filter((choice) => choice.value !== 'unregistered_participation') : options" />
          </label>
          <p v-else>未报名参加</p>
        </div>
        <fieldset v-if="!editing && status !== 'unregistered_participation'" class="person-fieldset">
          <legend>活动人员</legend>
          <ActivityPeoplePicker :carried="carried" purpose="incident" v-model="selected" :activity-id="activityId" @denied="denied" />
        </fieldset>
        <fieldset v-else-if="!editing" class="person-fieldset">
          <legend>未报名人员</legend>
          <div v-for="(person, i) in identities" :key="person.key" class="identity-row">
            <label>学号<input v-model.trim="person.student_no" required inputmode="numeric" :maxlength="maxLength.student.student_no" :pattern="studentNumber.source" /></label>
            <label>姓名<input v-model.trim="person.student_name" required /></label>
            <button v-if="identities.length > 1" type="button" class="quiet"
              :aria-label="`移除第 ${i + 1} 位人员`" @click="identities.splice(i, 1)">移除</button>
          </div>
          <button type="button" @click="identities.push(identity())">添加人员</button>
        </fieldset>
        <label class="reason-field">情况说明
          <textarea v-model="reason" required :maxlength="maxLength.incident_input.facts" rows="2" />
        </label>
        <template v-if="!editing">
          <div v-for="person in people" :key="person.key">
            <EvidenceUpload :model-value="files[person.key] ?? []" @update:model-value="files[person.key] = $event"
              purpose="incident_evidence" :activity-id="activityId" :disabled="locked"
              :label="person.label + '的材料（选填）'" @pending="pending[person.key] = $event" @denied="denied" />
          </div>
        </template>
      </fieldset>
      <p v-if="writeError" role="alert" class="save-error">{{ writeError }}
        <button v-if="stale" type="button" @click="closeForm">刷新记录</button>
      </p>
      <div class="page-actions">
        <button class="primary" :disabled="locked || uploading || !serviceDate || !reason.trim() || (!editing && !people.length)">
          {{ saving ? '正在保存…' : editing ? '保存修改' : '提交登记' }}
        </button>
        <DiscardFormButton :dirty="dirty" :disabled="saving || uploading" @discard="closeForm" />
        <button v-if="editing" type="button" :disabled="locked" class="quiet withdraw" @click="withdrawDialog?.showModal()">撤回登记</button>
      </div>
      <ConfirmAction v-if="editing && !stale" :key="editing.id + ':' + editing.version" ref="withdrawDialog"
        title="撤回异常登记" :description="`确定撤回 ${editing.student_name}（${editing.student_no}）在 ${editing.service_date} 的「${incidentKinds[editing.kind ?? 'other']}」记录？撤回后将退出后台待审队列。`"
        confirm-label="确认撤回登记" :busy="saving" :disabled="locked" :error="writeError" @confirm="save(true)" />
    </form>

    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="!visibleForm" class="page-actions">
      <span>服务日期</span><ActivityDateField label="筛选服务日期" v-model="filterDay" />
    </div>
    <HourIncidents :service-date="filterDay" v-show="!visibleForm" ref="list" mode="organizer" :paused="writesPaused" @edit="openForm" @denied="denied" />
  </section>
</template>
<style scoped>
.attendance-form {
  max-width: 42rem;
  padding: clamp(16px, 3vw, 24px);
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
.attendance-form h3 { margin-bottom: 16px; }
.attendance-form fieldset {
  display: grid;
  gap: 20px;
  min-inline-size: 0;
  margin: 0 0 20px;
  padding: 0;
  border: 0;
}
.date-and-status {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, max-content));
  --select-height: var(--date-field-height);
  align-items: start;
  gap: 12px;
}
.identity-row {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 12px 16px;
}
.date-field,
.date-and-status label,
.identity-row label,
.reason-field {
  display: grid;
  gap: 6px;
  font-size: 14px;
}
.identity-row label {
  flex: 1 1 9rem;
  min-width: 0;
}
.person-fieldset legend {
  padding: 0 0 6px;
  font-weight: 600;
}
.attendance-form .person-fieldset {
  display: block;
  margin-bottom: 0;
}
.identity-row {
  margin-bottom: 8px;
}
.save-error,
.withdraw {
  color: var(--danger);
}
</style>
