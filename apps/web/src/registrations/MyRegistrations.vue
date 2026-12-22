<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useRoute } from 'vue-router';
import { listMyRegistrations, type Registration } from '@hongyan/contracts';
import HourIncidents from '@hongyan/ui/HourIncidents.vue';
import RecordSummaryList from '@hongyan/ui/RecordSummaryList.vue';
import { onPageReturn, useListEntry } from '@hongyan/ui/onPageReturn';
import { usePageRead } from '@hongyan/ui/usePageRead';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import ParticipationList from './ParticipationList.vue';
import RegistrationAnswers from './RegistrationAnswers.vue';
import RequestQueue from './RequestQueue.vue';
import WithdrawRegistration from './WithdrawRegistration.vue';
import { registrationSummary } from './labels';

const route = useRoute();
const origin = useListEntry();
const item = computed(() => route.name === 'registrations' ? String(route.params.item || '') : '');
const preview = shallowRef<Registration>();
const feedback = ref('');
const { data: record, error, loading, refresh, clear } = usePageRead(
  item, async signal => {
    if (!item.value) return;
    const { data } = await listMyRegistrations({ query: { id: item.value }, signal, throwOnError: true });
    return data.data.items[0];
  }, denied,
);
const displayed = computed(() => record.value ?? (loading.value && preview.value?.id === item.value ? preview.value : undefined));
watch(item, () => { feedback.value = ''; });
watch(loading, busy => { if (!busy) preview.value = undefined; });
onPageReturn(() => { if (item.value) void refresh(false); });
function changed(msg: string, reset = false) {
  feedback.value = msg;
  void refresh(reset);
}
function denied() {
  clear();
  feedback.value = '';
  error.value ||= '当前无权查看该报名记录';
  window.dispatchEvent(new Event('hongyan-roles-changed'));
}
</script>

<template>
  <ParticipationList v-if="!item" @preview="preview = $event" />
  <section v-else class="reading-area">
    <RouterLink class="back-link" :to="{ path: '/registrations', query: route.query, state: origin ?? { returnFocus: 'registration-' + item } }">
      <UiIcon name="ArrowLeft" />返回我的参与
    </RouterLink>
    <h1>报名详情</h1>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重新读取</button></p>
    <RecordSummaryList v-else-if="displayed" :records="[registrationSummary(displayed)]" :aria-busy="loading" :inert="!record">
      <template #action="{ row }" v-if="record">
        <WithdrawRegistration v-if="record.can_withdraw" :key="record.id + ':' + record.version"
          :registration="record" :paused="loading" @changed="msg => row.id === item && changed(msg, true)" @denied="denied" />
        <RouterLink v-if="record.reapplication_status === 'open'" class="button primary compact"
          :to="{ path: '/activities/' + record.activity_id, query: { reapply: record.id }, state: { registrationReturn: route.fullPath } }">重新报名</RouterLink>
        <RouterLink v-else-if="record.activity_status !== 'archived' || record.status === 'accepted'" class="button compact"
          :to="{ path: '/activities/' + record.activity_id, query: { scope: record.activity_status === 'archived' ? 'mine' : undefined },
            state: { registrationReturn: route.fullPath } }">查看活动详情</RouterLink>
      </template>
    </RecordSummaryList>
    <p v-else-if="loading" role="status">正在读取报名记录…</p>
    <p v-else>未找到该报名记录</p>
    <template v-if="record">
      <HourIncidents :key="record.activity_id" mode="self" history :activity-id="record.activity_id" @denied="denied" />
      <RequestQueue v-if="['accepted', 'exited'].includes(record.status)" :key="item"
        :registration="record" :writes-paused="loading" @changed="changed" @denied="denied" />
      <RegistrationAnswers :registration="record" />
    </template>
  </section>
</template>
