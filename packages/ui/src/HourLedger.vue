<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { pageSize } from '@hongyan/contracts/fields';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listActivityHours, listMyHours, listStudentHours, type HourRecord } from '@hongyan/contracts';
import ActivityDateField from './ActivityDateField.vue';
import ExportButton from './ExportButton.vue';
import Pager from './Pager.vue';
import { onPageOverflow, pageNumber, usePageRead } from './usePageRead';
import { onPageReturn } from './onPageReturn';
import { useIdSelection } from './useSelection';

const props = defineProps<{ scope: { type: 'my_hours' } | { type: 'activity_hours'; activity_id: string }
  | { type: 'admin_student_hours'; student_id: string }; title: string; batchBase?: string; groupBase?: string; exportsPaused?: boolean }>();
const emit = defineEmits<{ denied: [] }>();
const route = useRoute(), router = useRouter();
const size = pageSize.default;
const activityId = computed(() => props.scope.type === 'activity_hours' ? props.scope.activity_id : '');
const studentId = computed(() => props.scope.type === 'admin_student_hours' ? props.scope.student_id : '');
const record = computed(() => typeof route.query.record === 'string' ? route.query.record : undefined);
const source = computed(() => props.scope.type === 'my_hours' && typeof route.query.source_id === 'string' ? route.query.source_id : undefined);
const myActivity = computed(() => props.scope.type === 'my_hours' && route.query.activity_id !== undefined
  ? String(route.query.activity_id) : undefined);
const page = computed(() => pageNumber(route.query.hour_page));
const filters = computed(() => ({
  from_date: typeof route.query.from_date === 'string' ? route.query.from_date : undefined,
  to_date: typeof route.query.to_date === 'string' ? route.query.to_date : undefined,
  include_history: route.query.include_history === 'true',
}));
const exportInput = computed(() => ({ ...props.scope, ...filters.value }));
const from = ref(''), to = ref(''), history = ref(false);
const datesChanged = computed(() => from.value !== (filters.value.from_date ?? '') || to.value !== (filters.value.to_date ?? ''));
const historyChanged = computed(() => history.value !== filters.value.include_history);
function applyFilters() {
  const query = { ...route.query, from_date: from.value || undefined, to_date: to.value || undefined,
    include_history: history.value ? 'true' : undefined, hour_page: undefined };
  if (router.resolve({ query }).fullPath === route.fullPath) return refresh(false);
  return router.replace({ query });
}
function goPage(next: number) {
  void router.push({ query: { ...route.query, hour_page: String(next) } });
}
const { data, error, loading, refresh, clear } = usePageRead(
  () => [activityId.value, studentId.value, page.value, filters.value, record.value, source.value, myActivity.value], async (signal) => {
    const query = { ...filters.value, record_id: record.value, page: record.value ? 1 : page.value, page_size: size };
    const scope = props.scope;
    const options = { query, signal, throwOnError: true as const };
    if (scope.type === 'my_hours') return (await listMyHours({ ...options, query: { ...query, source_id: source.value, activity_id: myActivity.value } })).data.data;
    if (scope.type === 'activity_hours') return (await listActivityHours({ path: { id: scope.activity_id }, ...options })).data.data;
    return (await listStudentHours({ path: { id: scope.student_id }, ...options })).data.data;
  }, () => { clearSelection(); emit('denied'); },
);
onPageOverflow(data, 'hour_page');
onPageReturn(() => { void refresh(false); });
const exportsBlocked = computed(() => props.exportsPaused || loading.value || !data.value || datesChanged.value);
const {
  selected,
  pageIds: pageStudents,
  pageChecked,
  pageIndeterminate,
  togglePage,
  clear: clearSelection,
} = useIdSelection(() => (data.value?.items ?? []).map((row) => row.student_id));
const summaryExportInput = computed(() => ({
  type: 'activity_hours' as const,
  activity_id: activityId.value,
  from_date: filters.value.from_date,
  to_date: filters.value.to_date,
  student_ids: [...selected.value],
}));
watch(
  [
    () => filters.value.from_date,
    () => filters.value.to_date,
    () => filters.value.include_history,
    activityId,
    studentId,
    myActivity,
    () => props.scope.type,
  ],
  ([start, end, includeHistory]) => {
    from.value = start ?? '';
    to.value = end ?? '';
    history.value = includeHistory;
    clearSelection();
  },
  { immediate: true },
);
const statuses: Record<HourRecord['status'], string> = { current: '有效', superseded: '已更正', voided: '已撤销' };
defineExpose({ refresh, clear });
</script>
<template>
  <section class="ledger">
    <div class="page-title">
      <component :is="scope.type === 'my_hours' ? 'h1' : 'h2'">{{ title }}</component>
    </div>
    <slot name="links" />
    <div v-if="record || source || myActivity !== undefined" class="page-actions">
      <span>{{ source ? '本次通知关联的台账记录' : record ? '关联台账记录' : '仅看本活动时长' }}</span>
      <RouterLink v-if="typeof route.query.appeal_id === 'string'" class="back-link"
        :to="{ path: (scope.type === 'my_hours' ? '/mine/feedback/' : '/manage/appeals/') + route.query.appeal_id,
          query: { appeal_page: route.query.appeal_page, appeal_status: route.query.appeal_status, activity_id: route.query.appeal_activity_id } }">返回关联反馈</RouterLink>
      <RouterLink :to="{ path: route.path, query: { ...route.query, record: undefined, source_id: undefined, activity_id: undefined, hour_page: undefined } }">查看完整台账</RouterLink>
    </div>
    <form v-if="!record && !source" class="hour-filters" @submit.prevent="applyFilters">
      <div>起始日期<ActivityDateField label="起始日期" v-model="from" /></div>
      <div>结束日期<ActivityDateField label="结束日期" v-model="to" /></div>
      <label><input type="checkbox" v-model="history" />包含更正与撤销历史</label>
      <button type="submit" class="primary">查询时长</button>
    </form>
    <p v-if="myActivity === undefined && (datesChanged || historyChanged)" role="status">筛选条件已修改，请先查询时长再导出{{ datesChanged ? '' : '明细' }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重读台账</button></p>
    <p v-else-if="loading && !data" role="status">正在读取台账…</p>
    <div v-if="data || loading" class="ledger-summary">
      <template v-if="data">
        <p>筛选范围内累计 <strong>{{ data.total_hours }} 小时</strong></p>
        <span class="meta-line">共 {{ data.total }} 条记录</span>
      </template>
      <template v-if="!record && scope.type === 'activity_hours'">
        <span class="meta-line">已选 {{ selected.size }} 名学生</span>
        <ExportButton
          :input="exportInput"
          :disabled="exportsBlocked || historyChanged"
          create-label="导出全部明细"
          download-label="下载全部明细"
          @recheck="refresh()"
        />
        <ExportButton
          :input="summaryExportInput"
          :disabled="exportsBlocked || !selected.size"
          create-label="导出所选学生汇总"
          download-label="下载所选学生汇总"
          @recheck="refresh()"
        />
      </template>
      <ExportButton v-else-if="!record && !source && myActivity === undefined" :input="exportInput" :disabled="exportsBlocked || historyChanged" @recheck="refresh()" />
    </div>
    <template v-if="data">
      <p v-if="!data.items.length">当前条件下没有时长记录</p>
      <div v-else class="scroll-table record-table-stacked ledger-table">
        <table aria-label="时长明细">
          <thead><tr>
            <th v-if="scope.type === 'activity_hours'" class="select-cell">
              <input
                v-if="pageStudents.length"
                type="checkbox"
                aria-label="选择本页学生"
                :checked="pageChecked"
                :indeterminate="pageIndeterminate"
                @change="togglePage(($event.target as HTMLInputElement).checked)"
              />
            </th>
            <th v-if="scope.type === 'activity_hours'">学生</th>
            <th scope="col">活动</th><th scope="col">服务日期</th><th scope="col">时长</th>
            <th scope="col">状态</th><th scope="col">账务来源</th>
            <th v-if="$slots.actions" scope="col">操作</th>
          </tr></thead>
          <tbody><tr v-for="row in data.items" :key="row.id" :class="{ selected: route.query.record === row.id }">
            <td v-if="scope.type === 'activity_hours'" class="select-cell">
              <input
                type="checkbox"
                :aria-label="'选择学生 ' + row.student_no"
                :value="row.student_id"
                v-model="selected"
              />
            </td>
            <td v-if="scope.type === 'activity_hours'" data-label="学生">{{ row.student_name }}<small>{{ row.student_no }}</small></td>
            <th scope="row">{{ row.activity_title ?? row.activity_code }}<small v-if="row.activity_title">{{ row.activity_code }}</small></th>
            <td data-label="服务日期">{{ row.service_date }}</td>
            <td data-label="时长">{{ row.credited_hours }} 小时</td>
            <td data-label="状态"><span class="state-chip" :class="{ neutral: row.status !== 'current' }">{{ statuses[row.status] }}</span></td>
            <td data-label="账务来源">
              <details>
                <summary>获批安排 v{{ row.origin_schedule_revision }}</summary>
                <div class="ledger-source">
                  <span v-if="row.reviewed_at">入账 {{ localDateTime(row.reviewed_at) }}</span>
                  <span v-if="row.batch_id">入账批次
                    <RouterLink class="button compact" v-if="batchBase" :to="batchBase + '/' + row.batch_id">H-{{ row.batch_id }}</RouterLink>
                    <span v-else>H-{{ row.batch_id }}</span>
                  </span>
                  <span v-if="row.correction_group_id">补记修复组
                    <RouterLink class="button compact" v-if="groupBase" :to="groupBase + '/' + row.correction_group_id">{{ row.correction_group_id }}</RouterLink>
                    <span v-else>{{ row.correction_group_id }}</span>
                  </span>
                  <span v-if="row.voided_by_batch_id">撤销批次 H-{{ row.voided_by_batch_id }}</span>
                  <span v-if="row.voided_by_group_id">撤销修复组 {{ row.voided_by_group_id }}</span>
                  <span v-if="row.supersedes_record_id">前一笔记录 {{ row.supersedes_record_id }}</span>
                  <span>记录编号 {{ row.id }}</span>
                  <span v-if="row.remark">{{ row.remark }}</span>
                </div>
              </details>
            </td>
            <td v-if="$slots.actions" data-label="操作"><slot name="actions" :row="row" /></td>
          </tr></tbody>
        </table>
      </div>
      <Pager v-if="data.total > data.page_size" :page="page" :size="data.page_size" :total="data.total" @change="goPage" />
    </template>
  </section>
</template>
<style scoped>
.hour-filters { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin-block: 16px; }
.hour-filters > label { display: inline-flex; align-items: center; gap: 8px; }
.hour-filters > label input { margin: 0; }
.hour-filters > :is(label, button) { min-height: var(--date-field-height); }
.ledger-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; background: var(--surface); padding: 10px 14px; margin-bottom: 12px; }
.ledger-summary p { margin: 0; }
.ledger-summary strong { color: var(--brand); font-size: 20px; font-variant-numeric: tabular-nums; }
.ledger-summary :deep(.page-actions) { margin: 0; }
.ledger-summary > :deep(.page-actions) { display: contents; }
.select-cell { width: 2.5rem; }
.ledger-table th, .ledger-table td { white-space: normal; overflow-wrap: anywhere; vertical-align: top; }
.ledger-table small { display: block; color: var(--muted); }
.ledger-source { display: grid; gap: 4px; min-width: 10rem; max-width: 24rem; font-size: 13px; }
</style>
