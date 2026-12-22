<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listMyNotices, listMyParticipations, type Registration } from '@hongyan/contracts';
import { registrationLabels, registrationItemLabel, serviceDateText } from '@hongyan/contracts/activity';
import { localDateTime, statusLabels } from '@hongyan/ui/activityDisplay';
import { fieldValue } from '@hongyan/ui/activityFields';
import Pager from '@hongyan/ui/Pager.vue';
import RecordSummaryList from '@hongyan/ui/RecordSummaryList.vue';
import UiSelect from '@hongyan/ui/UiSelect.vue';
import { onListReturn, onPageReturn } from '@hongyan/ui/onPageReturn';
import { onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';
import { registrationSummary } from './labels';

defineEmits<{ preview: [record: Registration] }>();
const route = useRoute(), router = useRouter();
const options = [
  { value: '', label: '全部状态' },
  ...Object.entries(registrationLabels).map(([value, label]) => ({ value, label })),
  { value: 'unregistered', label: '无报名记录' },
];
function decisions(rows: Registration[]) {
  return [...new Set(rows.map(r => registrationLabels[r.status]))].join('、');
}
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
  () => JSON.stringify([page.value, status.value, keyword.value]),
  async signal => (await listMyParticipations({
    query: { page: page.value, page_size: 10, status: status.value || undefined, q: keyword.value || undefined },
    signal, throwOnError: true,
  })).data.data, denied,
);
onPageOverflow(data);
onListReturn(data);
const expanded = computed(() => data.value?.items.find(row => row.activity_id === route.query.expanded));
function toggle(id: string) {
  return router.replace({ query: { ...route.query, expanded: route.query.expanded === id ? undefined : id } });
}
const { data: notices, error: noticeError, refresh: readNotices } = usePageRead(
  () => expanded.value?.activity_id,
  async signal => {
    if (!expanded.value) return;
    return (await listMyNotices({
      query: { activity_id: expanded.value.activity_id, page_size: 3 }, signal, throwOnError: true,
    })).data.data;
  }, denied,
);
function denied() {
  clear();
  error.value ||= '当前无权查看参与记录';
  window.dispatchEvent(new Event('hongyan-roles-changed'));
}
onPageReturn(() => {
  void refresh(false);
  if (expanded.value) void readNotices(false);
});
</script>

<template>
  <section class="reading-area">
    <h1>我的参与</h1>
    <form class="filters" @submit.prevent="filter(status)">
      <input type="search" aria-label="查找参与活动" placeholder="活动名称或编号" maxlength="100" v-model="search" />
      <UiSelect label="报名状态" :model-value="status" :options="options" @update:model-value="filter" />
      <button class="primary">搜索</button>
    </form>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重新读取</button></p>
    <p v-else-if="!data" role="status">正在读取参与记录…</p>
    <p v-else-if="!data.total">{{ status || keyword ? '暂无符合条件的参与记录' : '暂无参与记录' }}</p>
    <template v-else>
      <p class="meta-line">共 {{ data.total }} 个活动</p>
      <div :inert="loading" :aria-busy="loading">
        <article v-for="row in data.items" :key="row.activity_id" class="participation" :aria-labelledby="row.activity_id">
          <div class="page-title">
            <h2 :id="row.activity_id">{{ row.activity_title }}</h2>
            <button class="compact" :aria-expanded="expanded === row" @click="toggle(row.activity_id)">
              {{ expanded === row ? '收起' : '查看参与' }}
            </button>
          </div>
          <div class="meta-line">
            <span>{{ row.activity_code }}</span><span>{{ statusLabels[row.activity_status] }}</span>
            <span v-if="row.schedule">{{ row.schedule.schedule_type === 'continuous' ? registrationItemLabel(row.schedule) : serviceDateText(row.schedule) }}</span>
            <span v-if="!row.registrations.length">无报名记录</span>
            <span v-else-if="expanded !== row">{{ decisions(row.registrations) }}</span>
            <span>已确认 {{ row.total_hours }} 小时</span>
          </div>
          <div v-if="expanded === row" class="participation-detail">
            <div class="page-actions" v-if="row.activity_scope">
              <span>{{ [row.campus, row.location].filter(Boolean).join(' · ') }}</span>
              <RouterLink class="button compact" :to="{ path: '/activities/' + row.activity_id,
                query: { scope: row.activity_scope === 'mine' ? 'mine' : undefined }, state: { registrationReturn: route.fullPath } }">查看活动详情</RouterLink>
            </div>
            <details v-if="row.schedule && ['weekly', 'custom'].includes(row.schedule.schedule_type)">
              <summary>查看具体服务时间</summary>
              <p>{{ fieldValue('schedule', row.schedule) }}</p>
            </details>
            <RecordSummaryList v-if="row.registrations.length" :records="row.registrations.map(registrationSummary)">
              <template #action="{ row: entry }">
                <RouterLink class="button compact" :id="'registration-' + entry.id" :to="{ path: '/registrations/' + entry.id, query: route.query }"
                  @click="$emit('preview', { ...entry.registration, activity_title: row.activity_title, activity_status: row.activity_status })">
                  {{ row.activity_status === 'published' ? '办理与进度' : '查看报名记录' }}
                </RouterLink>
              </template>
            </RecordSummaryList>
            <div class="page-actions">
              <RouterLink class="button compact" :to="{ path: '/mine/hours', query: { activity_id: row.activity_id } }">查看本活动时长</RouterLink>
              <RouterLink class="button compact" :to="{ path: '/mine/feedback', query: { activity_id: row.activity_id } }">活动记录与反馈</RouterLink>
              <span v-if="row.incident_count || row.appeal_count" class="meta-line">{{ row.incident_count }} 条活动记录 · {{ row.appeal_count }} 条反馈</span>
            </div>
            <div class="page-title">
              <h3>相关通知</h3>
              <RouterLink class="button compact" :to="{ path: '/notices', query: { activity_id: row.activity_id } }">查看本活动通知</RouterLink>
            </div>
            <p v-if="noticeError" role="alert">{{ noticeError }} <button @click="readNotices()">重读通知</button></p>
            <p v-else-if="!notices" role="status">正在读取通知…</p>
            <p v-else-if="!notices.total">暂无相关通知</p>
            <div v-else class="entry-list">
              <RouterLink v-for="notice in notices.items" :key="notice.id" :to="{ path: '/notices/' + notice.id, query: { activity_id: row.activity_id } }">
                <div><strong>{{ notice.title }}</strong><small class="meta-line">{{ localDateTime(notice.published_at) }}</small></div>
                <span v-if="!notice.read_at" class="state-chip">未读</span>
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
.participation { padding: 16px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.page-title { justify-content: space-between; margin-bottom: 8px; }
.page-title :is(h2, h3) { margin: 0; flex: 1; }
details p { white-space: pre-line; }
.participation-detail { margin-top: 12px; }
.participation-detail .page-actions { margin-block: 12px; }
</style>
