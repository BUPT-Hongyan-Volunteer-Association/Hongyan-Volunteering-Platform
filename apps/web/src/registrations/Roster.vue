<script lang="ts">
import { timeZone } from '@hongyan/contracts/calendar';
import { maxItems, maxLength } from '@hongyan/contracts/fields';
// 仅携带离开名单的提示，不跨活动保存个人数据。
let selectionClearedOnLeave = false;
</script>
<script setup lang="ts">
import DiscardFormButton from '@hongyan/ui/DiscardFormButton.vue';
import { peopleHandoff, type PeoplePurpose } from './people-handoff';
import RegistrationAnswers from './RegistrationAnswers.vue';
import AnswerFilters from './AnswerFilters.vue';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import { computed, inject, nextTick, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';
import {
  ApiError,
  createCommand,
  decideRegistration,
  decideRegistrationsAtomically,
  type RegistrationDecision,
  listActivityRegistrations,
  type Registration,
  type ActivityRosterPage,
} from '@hongyan/contracts';
import { canChangeRegistration, registrationCapacity, registrationLabels, selectedByItem } from '@hongyan/contracts/activity';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import ExportButton from '@hongyan/ui/ExportButton.vue';
import { onPageReturn } from '@hongyan/ui/onPageReturn';
import { pageCount, noAccess } from '@hongyan/ui/usePageRead';
import { useIdSelection } from '@hongyan/ui/useSelection';
import Pager from '@hongyan/ui/Pager.vue';
const props = defineProps<{ writesPaused: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const handoff = inject(peopleHandoff);
const restored = handoff?.restoreFilters();
const route = useRoute(),
  q = ref(restored?.search ?? ''),
  state = ref<Registration['status'] | ''>(restored?.status ?? 'submitted'),
  page = ref(restored?.page ?? 1),
  notice = ref(selectionClearedOnLeave ? '离开上次名单时已清空选择' : ''),
  inspected = ref<Registration>();
selectionClearedOnLeave = false;
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone,
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const filters = ['submitted', 'accepted', 'waitlisted', ''] as const;
const lessCommon = (Object.keys(registrationLabels) as Registration['status'][]).filter(status =>
  !filters.some(key => key === status));
const labels = { ...registrationLabels, submitted: '待处理', waitlisted: '候补' };
const result = shallowRef<ActivityRosterPage>();
const { selected, pageChecked, pageIndeterminate, togglePage } = useIdSelection(
  () => (result.value?.items ?? []).map((row) => row.id),
);
const itemId = ref(restored?.item ?? ''), answerFilters = ref(''), searchInput = ref(q.value);
const pools = computed(() => result.value?.item_availability ?? []);
const poolsById = computed(() => new Map(pools.value.map(pool => [pool.item_id, pool])));
const hasItems = computed(() => pools.value.some(pool => pool.item_id));
const queryFilters = computed(() => ({
  item_id: itemId.value || undefined,
  answer_filters: answerFilters.value || undefined,
}));
const readError = ref('');
const changingPage = ref(false);
const rowsUnavailable = computed(() => changingPage.value || searchInput.value.trim() !== q.value || !!readError.value);
const writeError = ref('');
const saving = ref(false);
const refreshRequired = ref(false);
const command = createCommand();
const filterExportInput = computed(() => ({
  type: 'activity_roster' as const,
  activity_id: String(route.params.id),
  ...queryFilters.value,
  ...(q.value.trim() && { q: q.value.trim() }),
  ...(state.value && { registration_status: state.value }),
}));
const selectedExportInput = computed(() => ({
  type: 'activity_roster' as const,
  activity_id: String(route.params.id),
  registration_ids: [...selected.value],
}));
const exportScope = ref<'filter' | 'selection'>('filter');
watch(() => selected.value.size, count => { if (!count) exportScope.value = 'filter'; });
const matchingTotal = computed(() => Object.values(result.value?.status_counts ?? {}).reduce((sum, count) => sum + count, 0));
const filterOptions = computed(() => Object.fromEntries(filters.map(key => [
  key, (key ? labels[key] : '全部') + ' ' + (key ? result.value?.status_counts[key] ?? 0 : matchingTotal.value),
])));
const detailHeading = ref<HTMLElement>();
let opener: HTMLElement | undefined;
async function inspect(row: Registration, target: EventTarget | null) {
  opener = target as HTMLElement;
  inspected.value = row;
  await nextTick();
  detailHeading.value?.focus();
}
async function closeDetail() {
  inspected.value = undefined;
  await nextTick();
  opener?.focus();
}
let filterVersion = 0;
let mounted = true;
let activeRead: AbortController | undefined;
let invalidated = false;
let versionsActivity: string | undefined;
async function load(background = false, paging = false) {
  activeRead?.abort();
  const request = new AbortController();
  activeRead = request;
  const needDefinitions = invalidated || !paging;
  invalidated = false;
  const activity = String(route.params.id);
  const previous = !needDefinitions && versionsActivity === activity ? result.value?.question_versions : undefined;
  if (!previous) versionsActivity = undefined;
  const reviewing = refreshRequired.value;
  if (!background || readError.value) changingPage.value = true;
  if (!background) inspected.value = undefined;
  readError.value = '';
  try {
    const { data } = await listActivityRegistrations({
      path: { id: activity },
      query: {
        scope: 'managed',
        include_question_versions: previous ? false : undefined,
        ...queryFilters.value,
        q: q.value.trim() || undefined,
        status: state.value || undefined,
        page: page.value,
      },
      signal: request.signal, throwOnError: true,
    });
    if (request.signal.aborted) return;
    const lastPage = pageCount(data.data);
    if (page.value > lastPage) {
      page.value = lastPage;
      return;
    }
    result.value = { ...data.data, question_versions: data.data.question_versions ?? previous };
    versionsActivity = activity;
    if (background && inspected.value) inspected.value = data.data.items.find(row => row.id === inspected.value?.id);
    if (reviewing && changingPage.value) refreshRequired.value = false;
  } catch (e) {
    if (request.signal.aborted) return;
    readError.value = e instanceof Error ? e.message : '名单读取失败';
    if (noAccess(e)) discardRoster();
  } finally {
    if (activeRead === request) {
      changingPage.value = false;
      activeRead = undefined;
      if (mounted && invalidated && !saving.value) sync();
    }
  }
}
const snapshots = shallowReactive(new Map<string, Registration>());
const conflicts = ref<{ id: string; text: string }[]>([]);
const batchReason = ref(''), singleReason = ref('');
function discardRoster() {
  invalidated = false; activeRead?.abort();
  filterVersion++;
  result.value = undefined;
  changingPage.value = false;
  inspected.value = undefined;
  selected.value.clear();
  conflicts.value = [];
  notice.value = '';
  writeError.value = '';
  emit('denied');
}
watch(() => inspected.value?.id, () => { singleReason.value = ''; }, { flush: 'sync' });
watch(() => [...selected.value], ids => {
  if (!ids.length || ids.some(id => !snapshots.has(id))) batchReason.value = '';
  for (const id of snapshots.keys()) if (!selected.value.has(id)) snapshots.delete(id);
  for (const row of result.value?.items ?? [])
    if (selected.value.has(row.id) && !snapshots.has(row.id)) snapshots.set(row.id, row);
}, { flush: 'sync' });
type Decision = RegistrationDecision['decision'];
const actions = { accepted: '录取', waitlisted: '设为候补', rejected: '不录取' } as const;
const transferring = ref(false);
const handoffPaused = computed(() => transferring.value || rowsUnavailable.value || saving.value || refreshRequired.value || props.writesPaused || !result.value);
const paused = computed(() => handoffPaused.value || !result.value?.can_decide);
async function moveSelection(purpose: PeoplePurpose) {
  if (!handoff || handoffPaused.value) return;
  const ids = [...new Set(batch.value.map(row => row.student_id))];
  const activityId = String(route.params.id), generation = filterVersion;
  const selection = [...selected.value].sort().join(',');
  transferring.value = true; writeError.value = '';
  try {
    await handoff.open(purpose, ids, () => mounted && generation === filterVersion &&
      activityId === route.params.id && selection === [...selected.value].sort().join(','),
      { status: state.value, search: q.value, item: itemId.value, answers: answerFilters.value, page: page.value });
  } catch (error) {
    if (mounted && generation === filterVersion) {
      if (noAccess(error)) discardRoster();
      else writeError.value = error instanceof Error ? error.message : '未能核对所选人员，请重试';
    }
  } finally { transferring.value = false; }
}
const batch = computed(() => [...snapshots.values()]);
function entryCount(rows: Registration[]) {
  return hasItems.value ? rows.length + ' 项（' + new Set(rows.map(row => row.student_id)).size + ' 人）'
    : rows.length + ' 人';
}
function decisionPlan(rows: Registration[]) {
  const choices = rows.length && result.value?.can_decide
    ? (Object.keys(actions) as Decision[]).filter(key => rows.every(row => canChangeRegistration(row.status, key)))
    : [];
  const blocked = new Set<Decision>();
  const items = Array.from(selectedByItem(rows), ([id, group]) => {
    const pool = poolsById.value.get(id);
    const seats = pool && registrationCapacity(pool, group);
    const reasons = new Set<string>();
    for (const key of choices) {
      if (key === 'rejected') continue;
      const reason = seats?.conflict(key) ?? '报名项已调整，请刷新名单';
      if (reason) {
        reasons.add(reason);
        blocked.add(key);
      }
    }
    return { id, label: pool?.item_label, count: group.count, seats, reason: [...reasons].join('、') };
  });
  const allowed = (key: Decision) => rows.length <= maxItems.bulk_registration_decision.items && choices.includes(key) && !blocked.has(key);
  return { choices, items, allowed };
}
const batchPlan = computed(() => decisionPlan(batch.value));
const singlePlan = computed(() => decisionPlan(inspected.value ? [inspected.value] : []));

async function decide(decision: Decision, single?: Registration) {
  if (paused.value || !(single ? singlePlan : batchPlan).value.allowed(decision)) return;
  const rows = single ? [single] : batch.value;
  const activityId = String(route.params.id);
  const filterKey = filterVersion;
  saving.value = true;
  writeError.value = '';
  conflicts.value = [];
  const reason = (single ? singleReason : batchReason).value.trim();
  const decisionInput = { decision, ...(reason && { reason }) };
  try {
    if (single) {
      const body = { ...decisionInput, expected_version: single.version };
      await decideRegistration({ path: { id: single.id }, query: { scope: 'managed' }, body,
        headers: command.headers('decide_registration', single.id, body), throwOnError: true });
    } else {
      const body = { ...decisionInput, items: rows.map(r => ({ registration_id: r.id, expected_version: r.version })) };
      await decideRegistrationsAtomically({ path: { id: activityId }, query: { scope: 'managed' }, body,
        headers: command.headers('bulk', activityId, body), throwOnError: true });
    }
    command.confirmed();
    if (!mounted || activityId !== route.params.id) return;
    if (filterKey !== filterVersion) { await load(); return; }
    const who = single ? single.student_name : entryCount(rows);
    notice.value = decision === 'waitlisted' ? '已将' + who + '设为候补'
      : decision === 'accepted' ? '已录取' + who : who + '已标为未录取';
    const remaining = new Set(selected.value);
    for (const r of rows) remaining.delete(r.id);
    selected.value = remaining;
    await load();
  } catch (e) {
    if (!mounted || activityId !== route.params.id) return;
    if (noAccess(e)) {
      discardRoster();
      readError.value = e instanceof Error ? e.message : '名单不可见';
      return;
    }
    if (filterKey !== filterVersion) return;
    writeError.value = e instanceof Error ? e.message : '决定提交失败';
    refreshRequired.value = e instanceof ApiError && e.status === 409;
    if (e instanceof ApiError) conflicts.value = (e.body?.details ?? []).flatMap(d => {
      const r = rows.find(r => r.id === d.resource_id);
      return r ? [{ id: r.id, text: r.student_name + '（' + r.student_no + '）' + d.message }] : [];
    });
  } finally { saving.value = false; if (mounted && invalidated) sync(); }
}
function reviewedRow(id: string) {
  const fresh = result.value?.items.find(r => r.id === id);
  return fresh && fresh.version !== snapshots.get(id)?.version ? fresh : undefined;
}
function confirmVersion(id: string) {
  const row = reviewedRow(id);
  if (!row) return;
  snapshots.set(id, row);
  conflicts.value = conflicts.value.filter(c => c.id !== id);
}
const otherStates = computed(() => [
  { value: '', label: '其他状态', disabled: true },
  ...lessCommon.map((value) => ({
    value,
    label: labels[value] + ' ' + (result.value?.status_counts[value] ?? 0),
  })),
]);
function clear() {
  filterVersion++;
  conflicts.value = [];
  batchReason.value = '';
  notice.value = selected.value.size ? '筛选或活动已变更，已清空选择' : '';
  inspected.value = undefined;
  writeError.value = '';
  selected.value.clear();
  page.value = 1;
}
let restoringAnswers = !!restored?.answers;
watch([q, state, itemId, answerFilters, () => route.params.id], () => {
  const returnPage = restoringAnswers && answerFilters.value === restored?.answers ? page.value : 1;
  restoringAnswers = false;
  clear();
  page.value = returnPage;
}, { flush: 'sync' });
watch(searchInput, (value, _, cleanup) => {
  const timer = window.setTimeout(() => { q.value = value.trim(); }, 200);
  cleanup(() => clearTimeout(timer));
});
function sync() {
  if (!mounted || document.hidden) return;
  if (activeRead || saving.value) { invalidated = true; return; }
  void load(true);
}
onPageReturn(sync);
watch([q, state, itemId, answerFilters, page], () => load(false, true));
watch(() => route.params.id, (id, _, cleanup) => {
  activeRead?.abort(); result.value = undefined; versionsActivity = undefined;
  let started = false;
  const initial = () => {
    if (started) return;
    started = true; void load();
  };
  const timer = window.setTimeout(initial, 150);
  const events = new EventSource('/api/v1/organizer/activities/' + encodeURIComponent(String(id)) + '/registration-events?scope=managed');
  events.onmessage = () => { if (started) sync(); else initial(); };
  events.onerror = initial;
  cleanup(() => { clearTimeout(timer); events.close(); });
}, { immediate: true });
onBeforeRouteLeave(() => { selectionClearedOnLeave = selected.value.size > 0; });
onUnmounted(() => {
  mounted = false; activeRead?.abort();
});
</script>
<template>
  <div class="roster-heading">
    <div class="page-title">
      <h2>报名名单</h2>
    </div>
    <p v-if="result" class="capacity">
      <UiIcon name="User" /> 已录取
      <strong>{{ result.accepted_count }} / {{ result.capacity }}</strong>
      {{ hasItems && !itemId ? '人次' : '人' }}
    </p>
  </div>
  <div v-if="result" class="status-filters" aria-label="报名状态">
    <StatusFilter label="报名状态" :model-value="state" :options="filterOptions"
      @update:model-value="state = $event as typeof state" />
    <UiSelect
      label="其他报名状态"
      :model-value="lessCommon.some((k) => k === state) ? state : ''"
      :options="otherStates"
      @update:model-value="state = $event as Registration['status']"
    />
    <UiSelect v-if="hasItems" label="报名项目" class="item-filter" wrap-label v-model="itemId"
      :options="[{ value:'', label:'全部岗位和时段' }, ...pools.map(p => ({value:p.item_id!,label:p.item_label}))]" />
  </div>
  <AnswerFilters :initial="restored?.answers" :versions="result?.question_versions ?? []" @change="answerFilters = $event" />
  <div class="page-actions roster-tools">
    <label class="search-field"
      ><UiIcon name="Search" /><input
        aria-label="姓名或学号"
        type="search"
        placeholder="搜索姓名或学号"
        v-model="searchInput"
    /></label>
    <label v-if="selected.size">导出范围
      <UiSelect label="导出范围" v-model="exportScope"
        :options="[{ value: 'filter', label: '当前筛选全部' }, { value: 'selection', label: '所选人员' }]" />
    </label>
    <ExportButton :input="exportScope === 'selection' ? selectedExportInput : filterExportInput"
      :disabled="rowsUnavailable || saving || writesPaused || !result || (exportScope === 'filter' && !result.total)"
      create-label="导出名单" download-label="下载名单文件" @recheck="load()" />
  </div>
  <div v-if="selected.size" class="page-actions roster-batch" aria-label="批量办理">
    <button class="quiet compact" :disabled="handoffPaused" @click="moveSelection('notice')">通知所选学生</button>
    <button class="quiet compact" :disabled="handoffPaused" @click="moveSelection('incidents')">为所选学生登记异常</button>
    <span class="state-chip attention">已选 {{ entryCount(batch) }}</span>
    <label v-if="batchPlan.choices.length">所选人员的处理说明（选填）<input v-model="batchReason" :maxlength="maxLength.bulk_registration_decision.reason" /></label>
    <button v-for="key in batchPlan.choices" :key="key" :disabled="paused || !batchPlan.allowed(key)"
      @click="decide(key)">{{ key === 'waitlisted' ? '所选设为候补' : actions[key] + '所选' }}</button>
    <small v-if="!result?.can_decide">本活动的报名决定已关闭</small>
    <small v-else-if="selected.size > maxItems.bulk_registration_decision.items">每批最多办理 {{ maxItems.bulk_registration_decision.items }} {{ hasItems ? '项' : '人' }}</small>
    <small v-else-if="!batchPlan.choices.length">所选状态无法统一办理，请调整选择或导出名单</small>
    <template v-else>
      <ul aria-label="所选报名项余量" class="balances">
        <li v-for="item in batchPlan.items" :key="item.id">
          {{ item.label }} · 已选 {{ item.count }} 人
          <template v-if="item.seats"> · 录取余 {{ item.seats.accepted }} 人 · 候补余 {{ item.seats.waitlisted }} 人 · 可新增报名 {{ item.seats.active }} 人</template>
          <strong v-if="item.reason">{{ item.reason }}</strong>
        </li>
      </ul>
      <button v-if="batchPlan.items.some(item => item.reason)" class="compact" :disabled="changingPage" @click="load()">刷新余量</button>
    </template>
  </div>
  <p v-if="notice" role="status">{{ notice }}</p>
  <p v-if="writeError" role="alert">
    {{ writeError }}
    <button
      v-if="refreshRequired"
      @click="
        writeError = '';
        load();
      "
    >
      刷新名单复核
    </button>
  </p>
  <ul v-if="conflicts.length" aria-label="冲突记录">
    <li v-for="c in conflicts" :key="c.id">{{ c.text }}
      <button v-if="!paused && selected.has(c.id) && reviewedRow(c.id)" @click="confirmVersion(c.id)">
        采用当前状态（{{ labels[reviewedRow(c.id)!.status] }}）
      </button>
      <button v-if="selected.has(c.id)" @click="selected.delete(c.id)">移出选择</button>
    </li>
  </ul>
  <p v-if="readError" role="alert">{{ readError }} <button @click="load()">重新读取名单</button></p>
  <p v-else-if="!result" role="status">正在读取名单…</p>
  <template v-if="result">
    <div v-if="result.total" class="scroll-table data-grid" :aria-busy="changingPage" :inert="rowsUnavailable">
      <table>
        <thead>
          <tr>
            <th>
              <label class="check-cell">
                <input
                  type="checkbox"
                  aria-label="选择本页"
                  :indeterminate="pageIndeterminate"
                  :checked="pageChecked"
                  @change="togglePage(($event.target as HTMLInputElement).checked)"
              /><span class="check-page" aria-hidden="true">选择本页</span></label>
            </th>
            <th>姓名</th>
            <th>学号</th>
            <th v-if="hasItems">报名项目</th>
            <th>申请时间</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in result.items" :key="r.id" :class="{ selected: selected.has(r.id) }">
            <td>
              <label class="check-cell">
                <input
                  type="checkbox"
                  :aria-label="'选择' + r.student_name"
                  :value="r.id"
                  v-model="selected"
              /></label>
            </td>
            <td class="person">{{ r.student_name }}</td>
            <td class="number">{{ r.student_no }}</td>
            <td v-if="hasItems" class="item">{{ r.item_label }}</td>
            <td class="submitted"><span aria-hidden="true" class="time-label">申请于 </span>{{ time.format(new Date(r.submitted_at)) }}</td>
            <td>
              <span class="icon-label"><UiIcon name="Document" />{{ labels[r.status] }}</span>
            </td>
            <td>
              <button class="button compact" :aria-label="'查看' + r.student_name" @click="inspect(r, $event.currentTarget)">
                查看
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="!rowsUnavailable" class="empty-state" role="status">
      <p>暂无匹配的报名</p>
      <button v-if="state && matchingTotal" @click="state = ''">查看全部状态（{{ matchingTotal }}）</button>
    </div>
    <div v-if="result.total" class="roster-pager">
      <div>
        <small v-if="hasItems">本页 {{ result.items.length }} 项，共 {{ result.total }} 人次、{{ result.unique_student_count }} 人</small>
        <small v-else>本页 {{ result.items.length }} 人，共 {{ result.total }} 人</small>
      </div>
      <Pager
        v-if="result.total > result.page_size"
        :page="page"
        :size="result.page_size"
        :total="result.total"
        @change="
          (p) => {
            page = p;
            inspected = undefined;
          }
        "
      />
    </div>
  </template>
  <section v-if="inspected" class="record">
    <div class="page-title">
      <h3 ref="detailHeading" tabindex="-1">{{ inspected.student_name }}的报名记录</h3>
      <DiscardFormButton :key="inspected.id" label="收起记录" :dirty="!!singleReason" :disabled="saving" @discard="closeDetail" />
    </div>
    <dl>
      <dt>学号</dt>
      <dd>{{ inspected.student_no }}</dd>
      <dt>申请时间</dt>
      <dd>{{ time.format(new Date(inspected.submitted_at)) }}</dd>
      <dt>状态</dt>
      <dd>{{ labels[inspected.status] }}</dd>
      <template v-if="inspected.item_label"><dt>报名项目</dt><dd>{{ inspected.item_label }}</dd></template>
      <template v-if="inspected.decision_reason"
        ><dt>处理说明</dt>
        <dd>{{ inspected.decision_reason }}</dd></template
      >
    </dl>
    <RegistrationAnswers :registration="inspected" />
    <template v-if="singlePlan.choices.length">
      <label class="single-note">给{{ inspected.student_name }}的处理说明（选填）<textarea v-model="singleReason" :maxlength="maxLength.registration_decision.reason" rows="2" /></label>
      <button v-for="key in singlePlan.choices" :key="key"
        :disabled="paused || !singlePlan.allowed(key)"
        @click="decide(key, inspected)">{{ key === 'accepted' && inspected.status === 'waitlisted' ? '手动补录' : actions[key] + '此人' }}</button>
      <small v-if="singlePlan.items[0].reason">{{ singlePlan.items[0].reason }}</small>
    </template>
  </section>
</template>
<style scoped>
.status-filters :deep(.item-filter) { flex: 1 1 14rem; max-width: 30rem; }
.record dd { white-space: pre-wrap; }
.single-note { display: grid; gap: 6px; max-width: 36rem; margin-block: 12px; }
.roster-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  margin-bottom: 10px;
}
.roster-heading .capacity {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
.capacity .ui-icon,
.icon-label .ui-icon {
  color: var(--brand);
}
.roster-tools .search-field {
  margin-right: auto;
}
.roster-tools .ui-icon {
  width: 16px;
  height: 16px;
}
.record {
  margin-top: 10px;
}
.balances {
  flex-basis: 100%;
  list-style: none;
  padding: 0;
  margin: 0;
  color: var(--muted);
  font-size: 14px;
  overflow-wrap: anywhere;
}
.balances strong { color: var(--danger); margin-left: 8px; }
@media (max-width: 700px) {
  .roster-tools .search-field { flex: 1 1 10rem; }
  .roster-tools .search-field input {
    width: 100%;
  }
  .roster-tools {
    gap: 6px;
  }
  .roster-tools button {
    font-size: 13px;
    padding-inline: 8px;
  }
}
.page-title h2 {
  font-size: 20px;
}
.capacity {
  margin: 14px 0 4px;
  font-size: 15px;
}
.capacity strong {
  font-size: 20px;
}
.status-filters,
.roster-pager {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
}
.status-filters {
  --select-width: 7rem;
  align-items: flex-end;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--line);
}
.roster-tools :deep(.page-actions) { min-width: 0; }
@media (max-width: 700px) {
  .status-filters { gap: 8px; padding-bottom: 0; border-bottom: none; }
  .status-filters :deep(.item-filter) { flex-basis: 9rem; }
  .status-filters :deep(.status-filter) { width: 100%; }
  .status-filters :deep(.status-options) { width: 100%; }
  .status-filters :deep(.status-options button) { padding-inline: 6px; }
  .empty-state { padding-block: var(--space-8); }
}
.roster-batch { padding: 12px; background: var(--surface); border-radius: var(--radius); margin-bottom: 16px; }
.roster-tools {
  margin: var(--space-8) 0;
}
.roster-tools input {
  margin-right: auto;
  width: min(100%, 230px);
}
input[type='checkbox'] {
  width: 16px;
  height: 16px;
  accent-color: var(--brand);
}
.roster-pager {
  justify-content: space-between;
}
.roster-pager small {
  color: var(--muted);
}
.record {
  padding: 12px 16px;
  background: var(--surface);
  border-radius: 6px;
}
.check-cell {
  display: grid;
  place-items: center;
  min-width: 44px;
  min-height: 36px;
  cursor: pointer;
}
.check-cell input {
  margin: 0;
}
@media (max-width: 700px), (pointer: coarse) {
  .check-cell {
    min-height: 44px;
  }
}
.check-page, .time-label { display: none; }
@media (min-width: 701px) {
  .data-grid tr > :first-child { width: 44px; padding: 0; text-align: center; }
  .data-grid { scroll-padding-left: 9rem; }
  .data-grid tr > :nth-child(2) {
    position: sticky;
    left: 44px;
    background: white;
    min-width: 5rem;
    max-width: 8rem;
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .data-grid thead tr > :nth-child(2) { background: var(--surface); }
  .data-grid tr.selected > :nth-child(2) { background: #eaf2ff; }
}
@media (max-width: 700px) {
  .data-grid { border-inline: 0; border-radius: 0; }
  .data-grid :is(thead, tbody) { display: block; }
  .data-grid thead tr { display: flex; background: var(--surface); }
  .data-grid thead th:first-child { padding: 0; border: 0; }
  .data-grid th:not(:first-child) { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; padding: 0; }
  .data-grid th .check-cell { display: flex; gap: 14px; padding-inline: 14px; }
  .check-page, .time-label { display: inline; }
  .data-grid tbody tr {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    column-gap: 6px;
    padding-block: 6px;
    border-top: 1px solid var(--line);
  }
  .data-grid tbody td { position: static; white-space: normal; overflow-wrap: anywhere; padding: 0; border: 0; }
  .data-grid tbody td:first-child { grid-row: 1 / 3; align-self: stretch; display: grid; }
  .person { font-weight: 600; }
  .number, .submitted { font-size: 13px; color: var(--muted); }
  .number { grid-row: 2; grid-column: 2; }
  .submitted { grid-row: 2; grid-column: 3 / -1; text-align: right; }
  .data-grid tbody td.item { grid-row: 3; grid-column: 2 / -1; padding-top: 4px; }
}
</style>
