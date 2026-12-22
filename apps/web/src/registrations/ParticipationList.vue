<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { searchLength } from '@hongyan/contracts/fields';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listMyParticipations, type CustomSchedule, type Participation, type Registration, type WeeklySchedule } from '@hongyan/contracts';
import { registrationLabels, registrationItemLabel, serviceDateText } from '@hongyan/contracts/activity';
import { fieldValue } from '@hongyan/ui/activityFields';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import { onListReturn } from '@hongyan/ui/onPageReturn';
import { listSize, onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';
import PendingNotices from '../notices/PendingNotices.vue';
import { denyInbox, onInboxEvents } from '../notices/inbox';
import { decisionLabel, nextStep, registrationSummary } from './labels';

defineEmits<{ preview: [record: Registration] }>();
const route = useRoute(), router = useRouter();
const options = [
  { value: '', label: '全部状态' },
  ...Object.entries(registrationLabels).map(([value, label]) => ({ value, label })),
  { value: 'unregistered', label: '无报名记录' },
];
function arrangement({ schedule, campus, location }: Participation) {
  const time = schedule?.schedule_type === 'continuous' ? registrationItemLabel(schedule) : schedule && serviceDateText(schedule);
  return [time, campus, location].filter(Boolean).join(' · ');
}
function serviceTimes(schedule: CustomSchedule | WeeklySchedule) {
  if (schedule.schedule_type === 'custom') return schedule.slots.map(registrationItemLabel).join('\n');
  const { duration_start_date, duration_end_date, ...slots } = schedule;
  return fieldValue('schedule', slots);
}
const activityId = computed(() => route.query.activity_id === undefined ? undefined : String(route.query.activity_id).toLowerCase());
const status = computed(() => String(route.query.status || '') as Registration['status'] | 'unregistered' | '');
const keyword = computed(() => String(route.query.q || ''));
const page = computed(() => pageNumber(route.query.page));
const search = ref(keyword.value);
watch(keyword, value => { search.value = value; });
function filter(value: string) {
  const q = search.value.trim();
  if (value === status.value && q === keyword.value && page.value === 1) return refresh();
  return router.push({ query: { status: value || undefined, q: q || undefined } });
}
const { data, error, loading, refresh, clear } = usePageRead(
  () => JSON.stringify([page.value, status.value, keyword.value, activityId.value]),
  async signal => (await listMyParticipations({
    query: { activity_id: activityId.value, page: page.value, page_size: listSize.summary, status: status.value || undefined, q: keyword.value || undefined },
    signal, throwOnError: true,
  })).data.data, denyInbox,
);
onPageOverflow(data);
onListReturn(data);
const expanded = computed(() => data.value?.items.find(row => row.activity_id === (activityId.value ?? route.query.expanded)));
function toggle(id: string) {
  return router.replace({ query: { ...route.query, expanded: route.query.expanded === id ? undefined : id } });
}
const noticeResult = ref('');
watch(() => route.fullPath, () => { noticeResult.value = ''; });
watch(data, value => { if (value) noticeResult.value = ''; });
const reload = () => refresh(false);
onInboxEvents(reload, () => {
  clear();
  noticeResult.value = '';
  error.value ||= '当前无权查看参与记录';
});
</script>

<template>
  <section class="reading-area">
    <h1>我的参与</h1>
    <RouterLink v-if="activityId" class="back-link" to="/registrations">查看全部参与</RouterLink>
    <form v-else class="filters" @submit.prevent="filter(status)">
      <input type="search" aria-label="查找参与活动" placeholder="活动名称或编号" :maxlength="searchLength" v-model="search" />
      <UiSelect label="报名状态" :model-value="status" :options="options" @update:model-value="filter" />
      <button class="primary">搜索</button>
    </form>
    <p v-if="error && noticeResult" role="status">{{ noticeResult }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重新读取</button></p>
    <p v-else-if="!data" role="status">正在读取参与记录…</p>
    <p v-else-if="!data.total">{{ activityId ? '本活动暂无你的参与记录' : status || keyword ? '暂无符合条件的参与记录' : '暂无参与记录' }}</p>
    <template v-else>
      <p v-if="!activityId" class="meta-line">共 {{ data.total }} 个活动</p>
      <div :inert="loading" :aria-busy="loading">
        <article v-for="row in data.items" :key="row.activity_id" class="participation" :aria-labelledby="row.activity_id">
          <div class="page-title">
            <h2 :id="row.activity_id">{{ row.activity_title }}</h2>
            <span class="next-step" :class="{ urgent: row.pending_notice_count }">{{ nextStep(row, status) }}</span>
            <button v-if="!activityId" class="compact" :aria-expanded="expanded === row" @click="toggle(row.activity_id)">
              {{ expanded === row ? '收起' : '查看参与' }}
            </button>
          </div>
          <div class="meta-line">
            <span>{{ row.activity_code }}</span>
            <span v-if="row.schedule">{{ arrangement(row) }}</span>
            <span v-if="!row.registrations.length">无报名记录</span>
            <span>已确认 {{ row.total_hours }} 小时</span>
          </div>
          <div v-if="expanded !== row && row.registrations.length" class="decisions">
            <span v-for="entry in row.registrations" :key="entry.id" :class="{ matched: status === entry.status }">
              {{ [entry.item_label, decisionLabel(entry.status, row.activity_status)].filter(Boolean).join(' · ') }}
            </span>
          </div>
          <div v-if="expanded === row" class="participation-detail">
            <PendingNotices :activity-id="row.activity_id" :pending-count="row.pending_notice_count"
              @stale="reload" @result="noticeResult = $event" />
            <details v-if="row.schedule?.schedule_type === 'weekly' || row.schedule?.schedule_type === 'custom'">
              <summary>查看具体服务时间</summary>
              <p>{{ serviceTimes(row.schedule) }}</p>
            </details>
            <ul v-if="row.registrations.length" class="summary-list entry-list" aria-label="本人报名项">
              <li v-for="entry in row.registrations.map(r => registrationSummary(r, row.activity_status))" :key="entry.id">
                <RouterLink :id="'registration-' + entry.id" :to="{ path: '/registrations/' + entry.id, query: route.query }"
                  @click="$emit('preview', { ...entry.registration, activity_title: row.activity_title, activity_status: row.activity_status })">
                  <div>
                    <strong :class="{ matched: entry.registration.status === status }">{{ entry.title }}</strong>
                    <small v-if="entry.summary" class="meta-line">{{ entry.summary }}</small>
                  </div>
                  <span class="row-end">
                    <span class="state-chip">{{ entry.status }}</span>
                    <span class="sr-only">{{ row.activity_status === 'published' ? '办理与进度' : '查看报名记录' }}</span>
                    <UiIcon name="ArrowRight" />
                  </span>
                </RouterLink>
              </li>
            </ul>
            <div class="page-actions">
              <RouterLink v-if="row.activity_scope" :id="'activity-' + row.activity_id" :to="{ path: '/activities/' + row.activity_id,
                query: { scope: row.activity_scope === 'mine' ? 'mine' : undefined }, state: { registrationReturn: route.fullPath } }">查看活动详情</RouterLink>
              <RouterLink :id="'hours-' + row.activity_id" :to="{ path: '/mine/hours', query: { activity_id: row.activity_id } }">查看本活动时长</RouterLink>
              <RouterLink :id="'feedback-' + row.activity_id" :to="{ path: '/mine/feedback', query: { activity_id: row.activity_id } }">活动记录与反馈</RouterLink>
              <span v-if="row.incident_count || row.appeal_count" class="meta-line">{{ row.incident_count }} 条活动记录 · {{ row.appeal_count }} 条反馈</span>
            </div>
            <div class="page-title">
              <h3>最近通知</h3>
              <RouterLink :id="'notices-' + row.activity_id" :to="{ path: '/notices', query: { activity_id: row.activity_id } }">查看本活动通知</RouterLink>
            </div>
            <p v-if="!row.recent_notices.length" class="meta-line">暂无相关通知</p>
            <div v-else class="entry-list">
              <RouterLink v-for="notice in row.recent_notices" :key="notice.id" :id="'notice-' + notice.id"
                :to="{ path: '/notices/' + notice.id, query: { activity_id: row.activity_id } }">
                <div><strong>{{ notice.title }}</strong><small class="meta-line">{{ localDateTime(notice.published_at) }}</small></div>
                <span v-if="notice.acknowledged || !notice.read" class="state-chip">{{ notice.acknowledged ? '已确认' : '未读' }}</span>
              </RouterLink>
            </div>
          </div>
        </article>
      </div>
      <Pager v-if="data.total > data.page_size" :page="page" :size="data.page_size" :total="data.total"
        @change="n => router.push({ query: { ...route.query, page: n, expanded: undefined } })" />
    </template>
  </section>
</template>

<style scoped>
.filters { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; --select-width: 10rem; }
.filters input { flex: 1 1 14rem; min-width: 0; }
.participation { container-type: inline-size; padding: 16px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.page-title { justify-content: space-between; margin-bottom: 8px; }
@container (max-width: 31rem) {
  .participation > .page-title { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; }
  .next-step { grid-column: 1; justify-self: start; }
  .participation > .page-title button { grid-column: 2; grid-row: 1 / 3; }
}
.page-title :is(h2, h3) { margin: 0; flex: 1; }
.next-step { color: var(--brand); font-size: 14px; font-weight: 600; }
.urgent, .matched { background: var(--yellow-tint); color: var(--ink); padding: 2px 6px; border-radius: 4px; }
.summary-list { margin: 0; padding: 0; list-style: none; }
.row-end { flex-shrink: 0; }
.decisions { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 8px; font-size: 14px; }
.participation-detail :is(.page-actions, .page-title) > a { display: inline-flex; align-items: center; min-height: var(--control-height); font-size: 14px; }
details p { white-space: pre-line; }
.participation-detail { margin-top: 12px; }
.participation-detail .page-actions { margin-block: 12px; }
</style>
