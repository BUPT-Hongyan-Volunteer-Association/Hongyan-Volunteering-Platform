<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listMyRegistrations, type Registration } from '@hongyan/contracts';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import RecordSummaryList from '@hongyan/ui/RecordSummaryList.vue';
import RegistrationAnswers from './RegistrationAnswers.vue';
import RequestQueue from './RequestQueue.vue';
import WithdrawRegistration from './WithdrawRegistration.vue';
import { onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import { localDateTime } from '@hongyan/ui/activityDisplay';
import { registrationLabels } from '@hongyan/contracts/activity';

const route = useRoute();
const router = useRouter();
const page = computed(() => pageNumber(route.query.page));
const status = computed(() => String(route.query.status || '') as Registration['status'] | '');
const item = computed(() => String(route.params.item || ''));
const options = [
  { value: '', label: '全部状态' },
  ...Object.entries(registrationLabels).map(([value, label]) => ({ value, label })),
];
const { data: result, error, loading: refreshing, refresh } = usePageRead(
  () => route.fullPath,
  async signal => {
    const { data } = await listMyRegistrations({
      query: item.value ? { id: item.value } : { page: page.value, page_size: 10, status: status.value || undefined },
      signal, throwOnError: true,
    });
    return data.data;
  },
);
const load = () => refresh(false);
// Retain the last authorized list across list/detail navigation. A detail preview must match the URL.
const lastList = shallowRef<typeof result.value>();
watch(result, value => { if (value && !item.value) lastList.value = value; }, { flush: 'sync' });
watch(error, value => { if (value) lastList.value = undefined; }, { flush: 'sync' });
onPageOverflow(lastList);
const displayed = computed(() => {
  if (result.value) return result.value.items;
  if (!lastList.value) return;
  if (!item.value) return lastList.value.items;
  const row = lastList.value.items.find(r => r.id === item.value);
  return row ? [row] : undefined;
});
const rows = computed(() =>
  (displayed.value ?? []).map((row) => ({
    id: row.id,
    activityId: row.activity_id,
    reapply: row.reapplication_status,
    archived: row.activity_status === 'archived',
    canViewActivity: row.activity_status !== 'archived' || row.status === 'accepted',
    title: row.activity_title || '活动报名',
    status: registrationLabels[row.status],
    date: row.submitted_at,
    dateLabel: localDateTime(row.submitted_at),
    summary: [
      row.activity_status === 'cancelled' && '活动已取消',
      row.activity_status === 'completed' && '活动已结束',
      row.pending_exit_request_id && '退出申请待处理',
      row.pending_restoration_request_id && '恢复申请待处理',
      row.item_label,
      row.reapplication_status === 'limit_reached' && '重新报名机会已用完',
      item.value && row.reapplication_status === 'closed' && '当前未开放报名，无法重新报名',
      item.value && row.reapplication_status === 'item_unavailable' && '原报名项已调整，可到活动详情查看当前开放的报名项',
      row.decision_reason && '处理说明 · ' + row.decision_reason,
    ]
      .filter(Boolean)
      .join('　'),
  })),
);
const feedback = ref('');
function changed(msg: string) {
  feedback.value = msg;
  void load();
}
function refreshAfterWithdrawal(id: string, msg: string) {
  if (id !== item.value) return;
  lastList.value = undefined;
  feedback.value = msg;
  // The previous permissions and reapplication status no longer describe this registration.
  void refresh();
}
function filter(value: string) {
  void router.push({ path: '/registrations', query: { status: value || undefined } });
}
watch(() => route.fullPath, () => { feedback.value = ''; });
onMounted(() => window.addEventListener('focus', load));
onUnmounted(() => {
  window.removeEventListener('focus', load);
});
</script>

<template>
  <section class="reading-area">
    <RouterLink v-if="item" class="back-link" :to="{ path: '/registrations', query: route.query }">
      <UiIcon name="ArrowLeft" />返回我的报名
    </RouterLink>
    <header class="page-heading">
      <h1>{{ item ? '报名详情' : '我的报名' }}</h1>
      <UiSelect
        v-if="!item"
        label="报名状态"
        :model-value="status"
        :options="options"
        @update:model-value="filter"
      />
    </header>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="load">重新读取</button></p>
    <p v-else-if="!displayed || (!result && !displayed.length)" role="status">正在读取报名记录…</p>
    <template v-else>
      <RecordSummaryList v-if="rows.length" :records="rows" :aria-busy="refreshing" :inert="!result">
        <template #action="{ row }">
          <RouterLink class="button primary compact" v-if="!item" :to="{ path: '/registrations/' + row.id, query: route.query }">办理与进度</RouterLink>
          <WithdrawRegistration v-if="item && result?.items[0]?.can_withdraw" :key="row.id + ':' + result.items[0].version"
            :registration="result.items[0]" :paused="refreshing" @changed="msg => refreshAfterWithdrawal(row.id, msg)" />
          <RouterLink v-if="item && row.reapply === 'open'" class="button primary compact"
            :to="{ path: '/activities/' + row.activityId, query: { reapply: row.id }, state: { registrationReturn: route.fullPath } }">重新报名</RouterLink>
          <RouterLink class="button compact" v-else-if="row.canViewActivity"
            :to="{
              path: '/activities/' + row.activityId,
              query: { scope: row.archived ? 'mine' : undefined },
              state: { registrationReturn: route.fullPath },
            }"
            >查看活动详情</RouterLink
          >
        </template>
      </RecordSummaryList>
      <p v-else>{{ item ? '未找到该报名记录' : '暂无符合条件的报名记录' }}</p>
      <HourIncidents v-if="item && result?.items[0]" :key="result.items[0].activity_id" mode="self" history :activity-id="result.items[0].activity_id" />
      <RequestQueue v-if="item && result?.items[0] && ['accepted', 'exited'].includes(result.items[0].status)" :key="item"
        :registration="result.items[0]" :writes-paused="refreshing" @changed="changed" />
      <RegistrationAnswers v-if="item && displayed[0]" :registration="displayed[0]" />
      <Pager
        v-if="!item && lastList"
        :page="page"
        :size="lastList.page_size"
        :total="lastList.total"
        @change="(n) => router.push({ query: { ...route.query, page: n } })"
      />
    </template>
  </section>
</template>
