<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { computed, ref } from 'vue';
import { getHourReconciliation, type GetHourReconciliationData, type HourBatch, type HourReconciliationStatus } from '@hongyan/contracts';
import ActivityDateField from '@hongyan/ui/ActivityDateField.vue';
import Pager from '@hongyan/ui/Pager.vue';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import { onPageReturn } from '@hongyan/ui/onPageReturn';
import { onPageOverflow, usePageRead } from '@hongyan/ui/usePageRead';

const props = defineProps<{ batch: HourBatch }>();
const emit = defineEmits<{ denied: [] }>();
const labels: Record<HourReconciliationStatus, string> = {
  needs_check: '仍需核对', listed: '本批已列', credited: '其他来源已入账', pending: '其他审批中', uncertain: '依据不足',
};
const query = ref<GetHourReconciliationData['query']>({ service_date: '' });
const { data, loading, error, refresh } = usePageRead(() => [props.batch.version, query.value], async signal => {
  if (!query.value.service_date) return;
  const path = { id: props.batch.activity_id, batch_id: props.batch.id };
  return (await getHourReconciliation({ path, query: query.value, signal, cache: 'no-store', throwOnError: true })).data.data;
}, () => emit('denied'));
const summary = computed(() => {
  if (!data.value) return;
  const { counts } = data.value;
  const { uncertain, ...confirmed } = counts;
  const matched = Object.values(confirmed).reduce((sum, count) => sum + count, 0);
  const options = Object.fromEntries(Object.entries(counts).map(([key, count]) =>
    [key, labels[key as HourReconciliationStatus] + ' ' + count]));
  return { options, matched, uncertain };
});
function turn(page: number) {
  query.value = { ...query.value, page };
}
onPageOverflow(data, turn);
onPageReturn(() => { if (query.value.service_date) void refresh(); });
</script>

<template>
  <section class="reading-area" aria-label="时长差异清单">
    <header class="page-actions">
      <div>
        <h3>时长差异清单</h3>
        <p class="meta-line">{{ batch.activity_title }} · {{ batch.activity_code }}</p>
      </div>
      <button v-if="data" @click="refresh()">刷新名单</button>
    </header>
    <div class="page-actions">
      <span>服务日期（北京时间）</span>
      <ActivityDateField label="核对服务日期" :model-value="query.service_date"
        @update:model-value="service_date => query = { service_date }" />
    </div>
    <p class="meta-line">可选原表未列的日期。按获批安排、岗位时段和录取历史逐人核对，同日多岗只计一次。不判定缺席，不影响送审</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重试核对</button></p>
    <p v-else-if="loading" role="status">正在核对名单…</p>
    <template v-else-if="data && summary">
      <p class="meta-line">
        <span>{{ data.service_date }} · {{ data.basis }}</span>
        <span>读取于 {{ localDateTime(data.read_at) }}（北京时间）</span>
      </p>
      <StatusFilter :label="'匹配录取 ' + summary.matched + ' 人' + (summary.uncertain ? '，依据不足者另列' : '')"
        :model-value="data.status" :options="summary.options"
        @update:model-value="status => query = { ...query, status: status as HourReconciliationStatus, page: 1 }" />
      <p v-if="!summary.matched && !summary.uncertain" role="status">当日没有匹配的录取记录</p>
      <p v-else-if="!data.total" role="status">此分类暂无人员</p>
      <ul v-else>
        <li v-for="person in data.items" :key="person.student_id">
          <div class="identity">
            <strong>{{ person.student_name }}</strong>
            <span>{{ person.student_no }}</span>
          </div>
          <div>
            <div class="meta-line">
              <span v-if="person.schedule_revision">获批版本 {{ person.schedule_revision }}</span>
              <span v-if="person.note">{{ person.note }}</span>
            </div>
            <details v-if="person.assignments.length > 1">
              <summary>查看 {{ person.assignments.length }} 个报名项</summary>
              <p v-for="assignment in person.assignments" :key="assignment">{{ assignment }}</p>
            </details>
            <p v-else>{{ person.assignments[0] }}</p>
          </div>
        </li>
      </ul>
      <Pager v-if="data.total > data.page_size" :page="data.page" :size="data.page_size" :total="data.total" @change="turn" />
    </template>
  </section>
</template>

<style scoped>
section { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-12); margin: var(--space-16) 0; overflow-wrap: anywhere; }
h3, p { margin: 0; }
header { justify-content: space-between; }
ul { margin: 0; padding: 0; list-style: none; }
li {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-8) var(--space-16);
  border-top: 1px solid var(--line);
  padding: var(--space-12) 0;
}
li > div { min-width: 0; flex: 2 1 26rem; }
.identity { flex: 1 1 13rem; display: flex; flex-wrap: wrap; align-content: start; gap: var(--space-4) var(--space-12); }
.identity span { white-space: nowrap; font-variant-numeric: tabular-nums; }
summary { cursor: pointer; color: var(--brand); line-height: var(--control-height); }
li p { text-wrap: balance; margin-top: var(--space-4); }
</style>
