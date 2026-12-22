<script setup lang="ts">
import { computed, ref } from 'vue';
import { getHourReconciliation, type HourBatch, type HourReconciliationStatus } from '@hongyan/contracts';
import ActivityDateField from '@hongyan/ui/ActivityDateField.vue';
import Pager from '@hongyan/ui/Pager.vue';
import StatusFilter from '@hongyan/ui/StatusFilter.vue';
import { localDateTime } from '@hongyan/ui/activityDisplay';
import { onPageReturn } from '@hongyan/ui/onPageReturn';
import { onPageOverflow, usePageRead } from '@hongyan/ui/usePageRead';

const props = defineProps<{ batch: HourBatch }>();
const emit = defineEmits<{ denied: [] }>();
const query = ref({ service_date: '', status: 'needs_check' as HourReconciliationStatus, page: 1 });
const { data, loading, error, refresh } = usePageRead(() => [props.batch.version, query.value], async signal => {
  if (!query.value.service_date) return;
  const path = { id: props.batch.activity_id, batch_id: props.batch.id };
  return (await getHourReconciliation({ path, query: query.value, signal, cache: 'no-store', throwOnError: true })).data.data;
}, () => emit('denied'));
const matched = computed(() => {
  const counts = data.value?.counts;
  return counts ? counts.needs_check + counts.listed + counts.credited + counts.pending : 0;
});
function turn(page: number) {
  query.value = { ...query.value, page };
}
onPageOverflow(data, turn);
onPageReturn(() => { if (query.value.service_date) void refresh(); });
</script>

<template>
  <section class="reading-area" aria-label="时长差异清单">
    <h3>时长差异清单</h3>
    <p>{{ batch.activity_title }} · {{ batch.activity_code }}</p>
    <div class="page-actions">
      <span>服务日期（北京时间）</span>
      <ActivityDateField label="核对服务日期" :model-value="query.service_date"
        @update:model-value="service_date => query = { service_date, status: 'needs_check', page: 1 }" />
      <button v-if="data" @click="refresh()">刷新名单</button>
    </div>
    <p class="meta-line">可选原表未列的日期。按获批安排、岗位时段与录取历史核对，同一人当日只计一次。清单不判定缺席，不影响送审</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重试核对</button></p>
    <p v-else-if="loading" role="status">正在核对名单…</p>
    <template v-else-if="data">
      <p class="meta-line">{{ data.service_date }} · {{ data.basis }} · 读取于 {{ localDateTime(data.read_at) }}（北京时间）</p>
      <StatusFilter :label="'匹配录取 ' + matched + ' 人，依据不足者另列'" :model-value="data.status" :options="{
        needs_check: '仍需核对 ' + data.counts.needs_check, listed: '本批已列 ' + data.counts.listed,
        credited: '其他来源已入账 ' + data.counts.credited, pending: '其他审批中 ' + data.counts.pending,
        uncertain: '依据不足 ' + data.counts.uncertain,
      }" @update:model-value="status => query = { ...query, status: status as HourReconciliationStatus, page: 1 }" />
      <p v-if="!matched && !data.counts.uncertain" role="status">当日没有匹配的录取记录</p>
      <p v-else-if="!data.total" role="status">此分类暂无人员</p>
      <ul v-else>
        <li v-for="person in data.items" :key="person.student_id">
          <div class="page-actions"><strong>{{ person.student_name }}</strong> {{ person.student_no }}
            <small v-if="person.schedule_revision">获批版本 {{ person.schedule_revision }}</small>
          </div>
          <details v-if="person.assignments.length > 1">
            <summary>查看 {{ person.assignments.length }} 个报名项</summary>
            <div v-for="assignment in person.assignments" :key="assignment">{{ assignment }}</div>
          </details>
          <div v-else>{{ person.assignments[0] }}</div>
          <small v-if="person.note">{{ person.note }}</small>
        </li>
      </ul>
      <Pager v-if="data.total > data.page_size" :page="data.page" :size="data.page_size" :total="data.total" @change="turn" />
    </template>
  </section>
</template>

<style scoped>
section { margin: var(--space-16) 0; overflow-wrap: anywhere; }
ul { padding: 0; list-style: none; }
li { display: grid; gap: var(--space-4); border-top: 1px solid var(--line); padding: var(--space-12) 0; }
small { color: var(--muted); }
</style>
