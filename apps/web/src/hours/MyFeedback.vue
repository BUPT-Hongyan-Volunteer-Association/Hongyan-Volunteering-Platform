<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { localDate } from '@hongyan/contracts/activity';
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue';
import { useRoute, useRouter, type RouteLocationNormalized } from 'vue-router';
import { ApiError, createAppeal, createCommand, isCsrfMismatch, listMyAppealActivities, listMyHours, listMyIncidents, type AppealInput } from '@hongyan/contracts';
import ActivityChoice from '@hongyan/ui/ActivityChoice.vue';
import EvidenceUpload from '@hongyan/ui/EvidenceUpload.vue';
import FormLeaveGuard from '../FormLeaveGuard.vue';
import HourAppeals from '@hongyan/ui/HourAppeals.vue';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import { useFormSession } from '@hongyan/ui/formSession';
import { message, noAccess, usePageRead } from '@hongyan/ui/usePageRead';

const route = useRoute(), router = useRouter();
const activityFilter = computed(() => route.query.activity_id === undefined ? undefined : String(route.query.activity_id));
const activityQuery = computed(() => ({ activity_id: activityFilter.value }));
const linked = computed(() => typeof route.query.target === 'string' ? route.query.target : undefined);
const incidentNotice = computed(() => !!(route.query.incident_id || route.query.source_batch_id));
const type = computed(() => linked.value && route.query.kind === 'incident' ? 'incident' : linked.value ? 'hours' : 'missing_hours');
const denied = ref(false);
const editing = computed(() => !denied.value && !route.params.item && (!!linked.value || route.query.new === '1'));
const { data: service, error: serviceError, refresh: reloadService } = usePageRead(
  () => editing.value && !linked.value ? activityFilter.value : undefined,
  async signal => {
    if (!editing.value || linked.value || activityFilter.value === undefined) return;
    const { data } = await listMyAppealActivities({ query: activityQuery.value, signal, throwOnError: true });
    if (!data.data.items[0]) throw new Error('本活动当前无法提交漏记反馈');
    return data.data.items[0];
  }, () => accessLost(),
);
const chosen = ref('');
const activity = computed(() => activityFilter.value === undefined ? chosen.value : service.value?.id ?? '');
const description = ref(''), day = ref(''), hours = ref(''), error = ref(''), busy = ref(false), saved = ref(false);
const evidence = ref<string[]>([]), evidencePending = ref(false);
const dirty = computed(() => !!(description.value || chosen.value || day.value || hours.value ||
  evidence.value.length || evidencePending.value));
const today = localDate(Date.now());
const command = createCommand();
const appeals = ref<InstanceType<typeof HourAppeals>>();
function changesForm(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  return to.path !== from.path || to.query.new !== from.query.new || to.query.activity_id !== from.query.activity_id ||
    to.query.target !== from.query.target || to.query.kind !== from.query.kind;
}
const { recover } = useFormSession();
const sessionNeedsCheck = ref(false);
let formVersion = 0;
onScopeDispose(() => { formVersion++; });
watch([type, linked, editing, activityFilter], () => {
  sessionNeedsCheck.value = false;
  if (editing.value) saved.value = false;
  formVersion++; busy.value = false; evidence.value = []; evidencePending.value = false;
  description.value = ''; chosen.value = ''; day.value = ''; hours.value = ''; error.value = ''; command.confirmed();
});
async function accessLost(text = '当前身份或记录已变化，请重新核对可办理的反馈。') {
  denied.value = true;
  window.dispatchEvent(new Event('hongyan-roles-changed'));
  await nextTick();
  await router.replace('/mine/feedback');
  denied.value = false;
  error.value = text;
}
async function checkFeedbackSession() {
  const version = formVersion;
  sessionNeedsCheck.value = true;
  const state = await recover();
  if (version !== formVersion || state === 'changed') return;
  if (state === 'ready') {
    try {
      const id = linked.value;
      const options = { throwOnError: true as const };
      let available = true;
      if (id && type.value === 'hours') available = (await listMyHours({ ...options, query: { record_id: id } })).data.data.total > 0;
      else if (id) available = (await listMyIncidents({ ...options, query: { incident_id: id } })).data.data.items[0]?.status === 'confirmed';
      else if (activity.value) available = (await listMyAppealActivities({ ...options, query: { activity_id: activity.value } })).data.data.total > 0;
      if (version !== formVersion) return;
      if (!available) { await accessLost(); return; }
      sessionNeedsCheck.value = false;
      error.value = '会话已更新，填写内容已保留。请核对后重试。';
      return;
    } catch (reason) {
      if (version !== formVersion) return;
      if (noAccess(reason)) { await accessLost(message(reason)); return; }
    }
  }
  error.value = '会话或反馈对象尚未核实，填写内容已保留。再次提交时将先重新核实。';
}
async function evidenceDenied(reason?: unknown) {
  if (isCsrfMismatch(reason)) await checkFeedbackSession();
  else await accessLost();
}
async function submit() {
  if (!description.value.trim() || busy.value || evidencePending.value) return;
  const version = formVersion;
  const body: AppealInput = {
    target_type: type.value, description: description.value.trim(),
    ...(evidence.value.length && { evidence_file_ids: evidence.value }),
    ...(linked.value ? { target_id: linked.value } : {
      activity_id: activity.value, service_date: day.value, ...(hours.value && { requested_hours: hours.value }),
    }),
  };
  busy.value = true; error.value = ''; saved.value = false;
  try {
    if (sessionNeedsCheck.value) { await checkFeedbackSession(); return; }
    const { data } = await createAppeal({ body, throwOnError: true,
      headers: command.headers('create_appeal', linked.value ?? activity.value + '/' + day.value, body) });
    if (version !== formVersion) return;
    command.confirmed();
    saved.value = true;
    await router.push({ path: '/mine/feedback/' + data.data.id, query: activityQuery.value });
    await appeals.value?.refresh(false);
  } catch (reason) {
    if (version !== formVersion) return;
    if (isCsrfMismatch(reason)) { await checkFeedbackSession(); return; }
    if (noAccess(reason)) await accessLost(message(reason));
    else error.value = message(reason);
    if (reason instanceof ApiError && reason.status !== undefined && reason.status < 500) command.confirmed();
  } finally { if (version === formVersion) busy.value = false; }
}
</script>
<template>
  <section class="reading-area feedback">
    <RouterLink class="back-link" to="/mine">返回我的</RouterLink>
    <h1>本人记录与反馈</h1>
    <p v-if="error && !editing" role="alert">{{ error }}</p>
    <p v-if="saved" role="status">反馈已提交</p>
    <RouterLink v-if="!editing && (incidentNotice || activityFilter !== undefined)" to="/mine/feedback">查看全部本人记录与反馈</RouterLink>
    <div class="page-actions" v-if="!route.params.item && !editing && !incidentNotice">
      <RouterLink class="button primary" :to="{ path: '/mine/feedback', query: { new: '1', ...activityQuery } }">提交漏记反馈</RouterLink>
      <RouterLink class="button compact" :to="{ path: '/mine/hours', query: activityQuery }">查看我的时长</RouterLink>
    </div>
    <form v-if="editing" class="feedback-form" @submit.prevent="submit">
      <h2>{{ type === 'missing_hours' ? '漏记反馈' : type === 'hours' ? '反馈这笔时长' : '异常申诉' }}</h2>
      <p v-if="serviceError" role="alert">{{ serviceError }} <button type="button" @click="reloadService()">重读活动</button></p>
      <p v-else-if="!linked && activityFilter !== undefined && !service" role="status">正在核对服务活动…</p>
      <fieldset v-else :disabled="busy">
        <template v-if="type === 'missing_hours'">
          <p v-if="service">{{ service.title }} · {{ service.activity_code }}</p>
          <ActivityChoice v-else v-model="chosen" label="服务活动" scope="appeal" @denied="accessLost()" />
          <label>服务日期<input type="date" v-model="day" :max="today" required /></label>
          <label>申报时长（小时，选填）<input type="text" inputmode="decimal" v-model="hours" pattern="(0\.[1-9]|[1-9][0-9]{0,2}(\.[0-9])?)" /></label>
        </template>
        <label>情况说明
          <textarea v-model="description" rows="4" :maxlength="maxLength.appeal_input.description" required
            :placeholder="type === 'missing_hours' ? '请说明实际服务内容。未报名者请注明参加方式与当日情况' : '请说明需要老师核实的情况'" />
        </label>
        <EvidenceUpload v-model="evidence" purpose="appeal_evidence" label="反馈材料（选填）"
          :target-id="linked" :activity-id="linked ? undefined : activity" :disabled="busy || (!linked && !activity)"
          @pending="evidencePending = $event" @denied="evidenceDenied" />
      </fieldset>
      <div class="page-actions">
        <button type="submit" class="primary" :disabled="busy || evidencePending || !description.trim() || (!linked && (!activity || !day))">提交反馈</button>
        <button type="button" @click="router.push({ path: '/mine/feedback', query: activityQuery })">{{ busy ? '返回反馈列表' : '取消' }}</button>
      </div>
      <FormLeaveGuard :dirty="!saved && dirty" :submitting="busy && !saved" :changes-form="changesForm" />
      <p v-if="error" role="alert">{{ error }}</p>
    </form>
    <template v-if="!route.params.item && !editing">
      <HourIncidents mode="self" history :activity-id="activityFilter" />
      <HourIncidents v-if="!incidentNotice && activityFilter === undefined" mode="self" />
    </template>
    <HourAppeals v-if="!editing && !incidentNotice" ref="appeals" mode="self" />
  </section>
</template>
<style scoped>
.feedback-form fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.feedback-form label { display: grid; gap: 6px; margin: 12px 0; max-width: 42rem; }
.feedback-form { padding-block: 8px; }
</style>
