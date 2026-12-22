<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { maxLength } from '@hongyan/contracts/fields';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  ApiError, createCommand, getMyEligibility, listRestrictions, listActivityIncidents, listIncidentsForReview, listMyIncidents, reviewIncident, revokeIncident,
  type Incident,
} from '@hongyan/contracts';
import EvidenceFiles from './EvidenceFiles.vue';
import ConfirmAction from './ConfirmAction.vue';
import DiscardFormButton from './DiscardFormButton.vue';
import IncidentEvidencePublication from './IncidentEvidencePublication.vue';
import StatusFilter from './StatusFilter.vue';
import Pager from './Pager.vue';
import { incidentKinds } from './hourDisplay';
import { listSize, message, noAccess, onPageOverflow, usePageRead } from './usePageRead';

const props = defineProps<{ mode: 'self' | 'organizer' | 'admin'; activityId?: string; serviceDate?: string; history?: boolean; paused?: boolean }>();
const emit = defineEmits<{ denied: []; edit: [row: Incident]; reviewed: [] }>();
const router = useRouter(), route = useRoute(), page = ref(1);
const studentId = computed(() => typeof route.query.student_id === 'string' ? route.query.student_id : undefined);
const incidentId = computed(() => props.mode !== 'organizer' && typeof route.query.incident_id === 'string' ? route.query.incident_id : undefined);
const sourceBatch = computed(() => props.mode === 'self' && typeof route.query.source_batch_id === 'string' ? route.query.source_batch_id : undefined);
const appealId = computed(() => props.mode === 'admin' && typeof route.query.appeal_id === 'string' ? route.query.appeal_id : undefined);
const labels: Record<Incident['status'], string> = { pending: '待审核', confirmed: '已认定违规', revoked: '已撤销', rejected: '未认定违规', withdrawn: '已撤回' };
const activityFilter = computed(() => props.activityId ?? (props.history && typeof route.query.activity_id === 'string' ? route.query.activity_id : undefined));
const status = computed(() => {
  const value = route.query.status;
  return props.mode === 'admin' && typeof value === 'string' && Object.hasOwn(labels, value)
    ? value as Incident['status'] : 'all';
});
const { data, loading, error, refresh } = usePageRead(
  () => [props.mode, props.history, props.serviceDate, activityFilter.value, route.params.id, studentId.value, incidentId.value, sourceBatch.value, page.value, status.value], async (signal) => {
    const query = { page: page.value, page_size: listSize.review };
    const options = { query, signal, throwOnError: true as const };
    if (props.mode === 'self') return (await listMyIncidents({ ...options, query: { ...query, view: props.history ? 'activity' : 'violations', activity_id: activityFilter.value, incident_id: incidentId.value, source_batch_id: sourceBatch.value } })).data.data;
    if (props.mode === 'organizer') return (await listActivityIncidents({
      ...options, path: { id: String(route.params.id) }, query: { ...query, scope: 'managed', service_date: props.serviceDate || undefined },
    })).data.data;
    return (await listIncidentsForReview({ ...options, query: { ...query, student_id: studentId.value, incident_id: incidentId.value,
      status: status.value === 'all' ? undefined : status.value } })).data.data;
  }, () => emit('denied'),
);
onPageOverflow(data, last => { page.value = last; });
function firstPage() {
  if (page.value === 1) return refresh();
  page.value = 1;
}
defineExpose({ firstPage });

const { data: rule, error: ruleError, refresh: readRule } = usePageRead(() => props.mode, async (signal) => {
  const options = { signal, throwOnError: true as const };
  if (props.mode === 'self' && !props.history) {
    const { data } = await getMyEligibility(options);
    if (data.data.mode === 'off' && data.data.decision === 'not_enforced')
      return '自动限制已关闭。异常记录不影响报名或录取，报名仍按活动状态、开放时间和剩余名额办理';
  }
  if (props.mode === 'admin') {
    const { data } = await listRestrictions({ ...options, query: { page: 1, page_size: 1 } });
    if (data.data.mode === 'off') return `自动限制已关闭，限制记录共 ${data.data.total} 条`;
  }
});
watch([status, studentId, incidentId, activityFilter, () => props.serviceDate], () => { page.value = 1; });
const selected = ref<Incident>(), reason = ref(''), result = ref(''), problem = ref(''), busy = ref(false);
const studentSummary = ref('');
const publication = ref('');
async function closePublication(saved = false, failure = '') {
  publication.value = '';
  problem.value = failure;
  result.value = saved ? '本人可见材料已更新' : '';
  if (saved || failure) await refresh();
}
const command = createCommand();
watch(selected, () => { reason.value = ''; studentSummary.value = ''; problem.value = ''; command.confirmed(); }, { flush: 'sync' });
watch([status, studentId, incidentId, page], () => { selected.value = undefined; publication.value = ''; result.value = ''; });
watch(data, (rows) => {
  if (selected.value && !rows?.items.some(row => row.id === selected.value?.id && row.version === selected.value.version)) {
    selected.value = undefined;
    if (rows) problem.value = '记录已更新，请重新核对';
  }
});
function verify() {
  if (!busy.value) void refresh(false);
}
onMounted(() => window.addEventListener('focus', verify));
onUnmounted(() => window.removeEventListener('focus', verify));
async function decide(kind: 'confirmed' | 'rejected' | 'revoked') {
  const row = selected.value;
  if (!row || busy.value || loading.value || !reason.value.trim()) return;
  busy.value = true; problem.value = ''; result.value = '';
  try {
    const path = { id: row.id };
    const fields = { expected_version: row.version, reason: reason.value.trim() };
    if (kind === 'revoked') {
      await revokeIncident({ path, body: fields, headers: command.headers('revoke_incident', row.id, fields), throwOnError: true });
    } else {
      const body = { ...fields, decision: kind,
        ...(studentSummary.value.trim() && { student_summary: studentSummary.value.trim() }) };
      await reviewIncident({ path, body, headers: command.headers('review_incident', row.id, body), throwOnError: true });
    }
    command.confirmed(); selected.value = undefined;
    result.value = '异常记录' + labels[kind];
    if (kind !== 'revoked') emit('reviewed');
    await refresh();
  } catch (error) {
    if (noAccess(error) || error instanceof ApiError && error.status === 409) {
      selected.value = undefined;
      await refresh();
    }
    problem.value = message(error);
  } finally { busy.value = false; }
}
</script>
<template>
  <section class="incident-list" :class="{ embedded: mode !== 'admin' }">
    <h1 v-if="mode === 'admin'">异常审核</h1>
    <h2 v-else-if="mode === 'self'">{{ activityId ? '本次活动记录' : history ? '个人活动记录' : '个人违规记录' }}</h2>
    <RouterLink v-if="history && !activityId && activityFilter" :to="{ query: { ...route.query, activity_id: undefined } }">查看所有活动</RouterLink>
    <section v-if="mode !== 'organizer' && !history" class="rules">
      <h3>{{ mode === 'self' ? '本人报名资格' : '报名限制规则' }}</h3>
      <p v-if="ruleError" role="alert">{{ ruleError }} <button @click="readRule()">重读资格规则</button></p>
      <p v-else role="status">{{ rule ?? '正在读取规则状态…' }}</p>
    </section>
    <RouterLink v-if="appealId" class="back-link" :to="{ path: '/manage/appeals/' + appealId, query: { appeal_page: route.query.appeal_page, appeal_status: route.query.appeal_status } }">返回异常申诉</RouterLink>
    <RouterLink v-else-if="incidentId && mode === 'admin'" class="back-link" to="/manage/incidents">返回异常队列</RouterLink>
    <StatusFilter v-if="mode === 'admin' && !incidentId" label="异常状态" :model-value="status" :options="{ all: '全部', ...labels }"
      @update:model-value="router.push({ query: { ...route.query, status: $event === 'all' ? undefined : $event } })" />
    <p v-if="result" role="status">{{ result }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重读异常记录</button></p>
    <p v-else-if="loading && !data" role="status">正在读取异常记录…</p>
    <p v-else-if="!data?.total">{{ mode === 'self' && !history ? '暂无个人违规记录' : '没有异常记录' }}</p>
    <ul v-else class="incident-rows">
      <li v-for="row in data.items" :key="row.id">
        <div class="page-title">
          <strong>{{ mode === 'self' ? row.activity_title : row.student_name }}<template v-if="row.student_no"> · {{ row.student_no }}</template></strong>
          <span class="state-chip">{{ labels[row.status] }}</span>
        </div>
        <div class="meta-line">
          <span v-if="mode === 'admin'">{{ row.activity_title }}</span>
          <span v-if="mode === 'self' && row.activity_code">活动编号 {{ row.activity_code }}</span>
          <span>{{ row.kind ? incidentKinds[row.kind] : row.source_type === 'hour_import' ? '时长表登记' : '其他' }}</span>
          <span>{{ row.service_date }}</span>
          <span v-if="row.source_type === 'hour_import'">来源：时长批次原表第 {{ row.source_row_number }} 行</span>
        </div>
        <p v-if="row.facts">{{ row.facts }}</p>
        <p v-if="row.review_reason">核实意见：{{ row.review_reason }}</p>
        <p v-if="row.student_summary">本人可见说明：{{ row.student_summary }}</p>
        <p v-if="row.revoke_reason">撤销原因：{{ row.revoke_reason }}</p>
        <div v-if="mode === 'admin' && row.revoked_at" class="meta-line">
          <span>撤销时间 {{ localDateTime(row.revoked_at) }}</span><span v-if="row.revoked_by">撤销人 {{ row.revoked_by }}</span>
        </div>
        <section v-if="row.evidence_file_ids?.length">
          <h3>{{ mode === 'self' ? '本人可见材料' : '异常原件' }}</h3>
          <EvidenceFiles :ids="row.evidence_file_ids" :files="row.evidence_files"
            :label="mode === 'self' ? '本人可见材料' : '异常原件'" @denied="refresh()" />
        </section>
        <section v-if="mode === 'admin' && row.student_visible_file_ids?.length">
          <h3>本人可见副本</h3>
          <EvidenceFiles :ids="row.student_visible_file_ids" :files="row.student_visible_files" label="本人可见副本" @denied="refresh()" />
        </section>
        <p v-if="row.student_evidence_note">材料说明：{{ row.student_evidence_note }}</p>
        <p v-else-if="mode === 'self' && row.status === 'confirmed' && !row.evidence_file_ids?.length">暂无向本人展示的附件</p>
        <small>记录编号 {{ row.id }}</small>
        <div class="page-actions">
          <button v-if="mode === 'organizer' && row.can_edit" :disabled="paused || loading" @click="emit('edit', row)">更正或撤回</button>
          <RouterLink v-if="history && !activityId && !incidentId && !sourceBatch && !activityFilter" class="button" :to="{ query: { ...route.query, activity_id: row.activity_id } }">只看本活动</RouterLink>
          <RouterLink class="button" v-if="mode === 'self' && row.status === 'confirmed'" :to="{ path: '/mine/feedback', query: { target: row.id, kind: 'incident' } }">申诉这条异常</RouterLink>
          <RouterLink class="button" v-if="mode === 'admin' && row.source_batch_id" :to="'/hours/' + row.source_batch_id">查看来源批次</RouterLink>
          <button v-if="mode === 'admin' && (row.can_review || row.status === 'confirmed')" :disabled="busy || loading" @click="publication = ''; selected = row">
            {{ row.status === 'pending' ? '审核异常' : '处理撤销' }}
          </button>
          <small v-if="mode === 'admin' && row.status === 'pending' && !row.can_review">本人登记，须由其他审核人员处理</small>
          <button v-if="mode === 'admin' && publication !== row.id" :disabled="busy || loading"
            @click="selected = undefined; publication = row.id; problem = ''; result = ''">设置本人可见材料</button>
        </div>
        <IncidentEvidencePublication v-if="mode === 'admin' && publication === row.id" :key="row.id + ':' + row.version" :incident="row"
          @done="closePublication(true)" @cancel="closePublication()" @refresh="closePublication(false, $event)" />
        <fieldset v-if="selected?.id === row.id && row.status === 'pending'" :disabled="busy || loading">
          <legend>核实意见</legend>
          <label>异常处理原因<textarea v-model="reason" rows="2" :maxlength="maxLength.incident_decision.reason" /></label>
          <label>给学生的核实说明（选填）
            <textarea v-model="studentSummary" rows="2" :maxlength="maxLength.incident_decision.student_summary" placeholder="审核后向当事人展示，请仅填写本人可见的事实" />
          </label>
          <div class="page-actions">
            <button class="primary" :disabled="!reason.trim()" @click="decide('confirmed')">认定违规</button>
            <button :disabled="!reason.trim()" @click="decide('rejected')">不认定违规</button>
            <DiscardFormButton :dirty="Boolean(reason || studentSummary)" :disabled="busy || loading" @discard="selected = undefined" />
          </div>
        </fieldset>
        <ConfirmAction v-if="mode === 'admin' && selected?.id === row.id && row.status === 'confirmed'" auto-open
          title="撤销已确认异常" description="确认后，这条异常记录将标记为已撤销，并保存撤销原因。"
          confirm-label="确认撤销异常" :disabled="loading || !reason.trim()" :busy="busy" :discard-changes="Boolean(reason)" :error="problem"
          @close="selected = undefined" @confirm="decide('revoked')">
          <p>{{ row.student_name ?? row.student_no }} · {{ row.activity_title }} · {{ row.service_date }}</p>
          <p v-if="row.facts">{{ row.facts }}</p>
          <label class="revoke-reason">撤销原因<textarea v-model="reason" rows="2" :maxlength="maxLength.reason_action.reason" required :disabled="busy || loading" /></label>
        </ConfirmAction>
      </li>
    </ul>
    <p v-if="problem && selected?.status !== 'confirmed'" role="alert">{{ problem }}</p>
    <Pager v-if="data && data.total > data.page_size" :page="page" :size="data.page_size" :total="data.total" @change="page = $event" />
  </section>
</template>
<style scoped>
.incident-list { overflow-wrap: anywhere; }
.incident-list.embedded { margin-block: 22px; }
.incident-rows { list-style: none; padding: 0; }
.incident-rows li { padding: 12px 0; border-block-start: 1px solid var(--line); }
.incident-rows fieldset { min-width: 0; border: 1px solid var(--line); padding: 12px; }
.incident-rows textarea { width: 100%; }
.incident-rows label { display: grid; gap: 6px; margin-bottom: 12px; }
.revoke-reason { display: grid; gap: 6px; }
.incident-rows small { color: var(--muted); }
.rules { margin-block: 16px; background: var(--surface); padding: 12px 16px; }
.rules h3, .rules p { margin: 4px 0; }
.incident-rows p { white-space: pre-wrap; }
</style>
