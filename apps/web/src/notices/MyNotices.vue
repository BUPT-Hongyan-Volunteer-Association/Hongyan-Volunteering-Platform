<script setup lang="ts">
import { localDateTime } from '@hongyan/contracts/calendar';
import { searchLength } from '@hongyan/contracts/fields';
import './notices.css';
import { computed, inject, ref, watch, watchEffect } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listMyNotices, type Notice } from '@hongyan/contracts';
import { denyInbox, inboxCountsKey, needsAck, useNoticeActions } from './inbox';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import RecordSummaryList from '@hongyan/ui/RecordSummaryList.vue';
import RecordWorkspace from '@hongyan/ui/RecordWorkspace.vue';
import { onListReturn, useListEntry } from '@hongyan/ui/onPageReturn';
import { listSize, onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';

const route = useRoute(),
  router = useRouter();
const page = computed(() => pageNumber(route.query.page));
const range = computed(() =>
  route.query.pending === '1' ? 'pending' : route.query.read === 'unread' ? 'unread' : 'all',
);
const scopes = [
  { key: 'all', label: '全部' },
  { key: 'unread', label: '未读' },
  { key: 'pending', label: '待确认' },
] as const;
const search = computed({
  get: () => String(route.query.search || ''),
  set: (value: string) =>
    router.replace({
      path: '/notices',
      query: { ...route.query, search: value || undefined, page: undefined },
    }),
});
const item = computed(() => String(route.params.item || ''));
const activity = computed(() =>
  typeof route.query.activity_id === 'string' ? route.query.activity_id : undefined,
);
const kinds: Record<Notice['notice_kind'], string> = {
  result: '报名结果',
  change: '活动信息变更',
  gathering: '集合通知',
  cancellation: '活动取消',
  hours_result: '时长结果',
  appeal_result: '申诉结果',
  other: '活动通知',
};
const { busy, feedback, markRead, ack } = useNoticeActions(focus, revokeInbox, ackId => {
  void refreshList(false);
  if (ackId && ackId === item.value) void refreshDetail();
});
watch([item, activity, range, search], () => { feedback.value = ''; });
const inboxCounts = inject(inboxCountsKey)!;
const globalList = computed(() => !item.value && !activity.value && !search.value.trim()
  && !route.query.notice_kind && !route.query.notice_id);
const listDenied = ref(false);
const {
  data: listing,
  error: listError,
  loading: listLoading,
  refresh: refreshList,
  clear: clearList,
} = usePageRead(
  () => JSON.stringify([activity.value, page.value, search.value, range.value]),
  async (signal) => {
    listDenied.value = false;
    const filter = range.value, q = search.value.trim(), activityId = activity.value, global = !q && !activityId;
    const { data } = await listMyNotices({
      query: {
        activity_id: activityId, page: page.value, page_size: listSize.summary, q: q || undefined,
        unread_only: filter === 'unread' || undefined,
        unacknowledged_only: filter === 'pending' || undefined,
        with_counts: true,
      },
      signal, throwOnError: true,
    });
    return { ...data.data, filter, q, global, activityId };
  },
  denyInbox, { keepPrevious: true },
);
onPageOverflow(listing);
onListReturn(() => !item.value && !listLoading.value && listing.value);
const listOrigin = useListEntry();
const attention = computed(() => listDenied.value ? { attention: 0 }
  : listing.value?.global ? listing.value.inbox_counts : undefined);
watchEffect(onCleanup => {
  if (!listDenied.value && (!globalList.value || listError.value)) return;
  inboxCounts.value = attention;
  onCleanup(() => { if (inboxCounts.value === attention) inboxCounts.value = undefined; });
});
const {
  data: detail,
  error: detailError,
  loading: detailLoading,
  refresh: refreshDetail,
  clear: clearDetail,
} = usePageRead(item, async (signal) => {
  const id = item.value;
  if (!id) return;
  const { data } = await listMyNotices({ query: { notice_id: id }, signal, throwOnError: true });
  const [notice] = data.data.items;
  return { notice: notice && await markRead(notice, signal) };
}, denyInbox);
const selected = computed(() => detail.value?.notice);
function state(notice: Notice) {
  if (!notice.is_current) return { label: notice.notice_kind === 'result' ? '历史结果' : '已被替代', tone: 'mute' };
  if (notice.acknowledged_at) return { label: '已确认', tone: 'done' };
  if (notice.follow_up_closed) return { label: '已停止跟进', tone: 'mute' };
  if (notice.read_at) return { label: notice.requires_ack ? '已读未确认' : '已读', tone: 'wait' };
  return { label: '未读', tone: 'new' };
}
const rows = computed(() =>
  (listing.value?.items || []).map((notice) => ({
    id: notice.id,
    to: needsAck(notice) ? undefined : { path: '/notices/' + notice.id, query: route.query },
    title: notice.title,
    context: kinds[notice.notice_kind] + ' · 第 ' + notice.information_version + ' 版',
    status: state(notice).label,
    summary: notice.body,
    date: notice.published_at, datePrefix: '发布于',
    unread: !notice.read_at,
    notice,
  })),
);
function focus() {
  void refreshList(false);
  if (item.value) void refreshDetail(false);
}
function revokeInbox() {
  listDenied.value = true;
  clearList();
  clearDetail();
  listError.value = '当前身份无法读取通知';
  if (item.value) detailError.value = listError.value;
}
</script>

<template>
  <section :class="{ 'reading-area': !item }">
    <h1>通知</h1>
    <RecordWorkspace :selected="!!item">
      <template #list>
        <div class="inbox-tools">
          <div v-if="activity" class="page-actions">
            <span>仅看{{ listing?.activityId === activity && listing.filter_activity_title ? '「' + listing.filter_activity_title + '」的通知' : '此活动的通知' }}</span>
            <RouterLink class="button compact" :to="{ path: '/notices', query: { ...route.query, activity_id: undefined, page: undefined } }">查看所有活动通知</RouterLink>
          </div>
          <nav class="section-nav" aria-label="通知筛选">
            <RouterLink
              v-for="scope in scopes"
              :key="scope.key"
              active-class=""
              exact-active-class=""
              :class="{ current: range === scope.key }"
              :aria-current="range === scope.key ? 'true' : 'false'"
              :to="{
                path: '/notices',
                query: {
                  ...route.query,
                  page: undefined,
                  pending: scope.key === 'pending' ? '1' : undefined,
                  read: scope.key === 'unread' ? 'unread' : undefined,
                },
              }"
            >
              {{ scope.label
              }}<span v-if="listing?.inbox_counts"> {{ listing.inbox_counts[scope.key] }}</span>
            </RouterLink>
          </nav>
          <label class="search-field"
            ><UiIcon name="Search" /><span class="sr-only">搜索通知</span>
            <input v-model="search" type="search" :maxlength="searchLength" placeholder="搜索标题或正文" />
          </label>
        </div>
        <p v-if="listError" role="alert">
          {{ listError }} <button @click="listDenied ? focus() : refreshList()">重新读取</button>
        </p>
        <p v-else-if="!listing" role="status">正在读取通知…</p>
        <div v-else :aria-busy="listLoading" :inert="listLoading">
          <div v-if="item && rows.length" class="entry-list notice-queue">
            <RouterLink
              v-for="row in rows"
              :key="row.id"
              :aria-current="row.id === item ? 'true' : undefined"
              :to="{ path: '/notices/' + row.id, query: route.query }"
            >
              <strong>{{ row.title }}</strong
              ><span class="state-chip neutral">{{ row.status }}</span>
            </RouterLink>
          </div>
          <RecordSummaryList v-else-if="rows.length" :records="rows">
            <template #action="{ row }">
              <div
                v-if="needsAck(row.notice)"
                class="confirm-action page-actions"
              >
                <RouterLink class="button compact" :id="'record-' + row.id" :to="{ path: '/notices/' + row.id, query: route.query }" :aria-label="row.title + ' · 查看通知'">查看通知</RouterLink>
                <button class="compact" :disabled="busy" @click="ack(row.notice)">确认收到</button>
              </div>
            </template>
          </RecordSummaryList>
          <p v-else role="status">
            {{
              listing.q
                ? '暂无匹配通知'
                : listing.filter === 'pending'
                  ? '没有待确认的通知'
                  : listing.filter === 'unread'
                    ? '没有未读通知'
                    : '暂时没有通知'
            }}
          </p>
          <Pager
            v-if="page > 1 || listing.total > listing.page_size"
            :page="page"
            :size="listing.page_size"
            :total="listing.total"
            @change="(n) => router.push({ path: '/notices', query: { ...route.query, page: n } })"
          />
        </div>
      </template>
      <template #detail>
        <RouterLink class="back-link" :to="{ path: '/notices', query: route.query, state: listOrigin }"
          ><UiIcon name="ArrowLeft" />返回通知</RouterLink
        >
        <p v-if="detailError" role="alert">
          {{ detailError }} <button @click="listDenied ? focus() : refreshDetail()">重新读取</button>
        </p>
        <p v-else-if="!detail" role="status">正在读取通知详情…</p>
        <section v-else-if="selected">
          <h2>{{ selected.title }}</h2>
          <div class="meta-line">
            {{ localDateTime(selected.published_at) }} 发布 · 第
            {{ selected.information_version }} 版
            <span class="state-chip" :data-tone="state(selected).tone">{{
              state(selected).label
            }}</span>
          </div>
          <p class="notice-body">{{ selected.body }}</p>
          <dl class="detail-fields">
            <dt>通知类型</dt>
            <dd>{{ kinds[selected.notice_kind] }}</dd>
            <dt>是否需要确认</dt>
            <dd>{{ selected.requires_ack ? '需要' : '不需要' }}</dd>
            <template v-if="selected.read_at"
              ><dt>已读时间</dt>
              <dd>{{ localDateTime(selected.read_at) }}</dd></template
            >
            <template v-if="selected.acknowledged_at"
              ><dt>确认时间</dt>
              <dd>{{ localDateTime(selected.acknowledged_at) }}</dd></template
            >
          </dl>
          <div class="row-actions">
            <button
              v-if="needsAck(selected)"
              class="primary"
              :disabled="busy || detailLoading"
              @click="ack(selected)"
            >
              确认收到
            </button>
            <RouterLink v-if="selected.activity_scope"
              class="button"
              :to="{
                query: { scope: selected.activity_scope === 'mine' ? 'mine' : undefined },
                path: '/activities/' + selected.activity_id,
                state: { noticeReturn: route.fullPath },
              }"
              >查看活动详情</RouterLink
            >
            <RouterLink v-for="target in selected.result_targets" :key="target.kind" class="button"
              :to="target.kind === 'appeal' ? '/mine/feedback/' + target.id
                : target.kind === 'hours' ? { path: '/mine/hours', query: { source_id: target.id, activity_id: selected.activity_id, include_history: 'true' } }
                  : { path: '/mine/feedback', query: target.kind === 'incident' ? { incident_id: target.id } : { source_batch_id: target.id } }">
              {{ target.kind === 'appeal' ? '查看这条反馈' : target.kind === 'hours' ? '查看本次时长记录' : '查看相关异常记录' }}
            </RouterLink>
            <template v-if="!selected.result_targets?.length">
              <RouterLink v-if="selected.notice_kind === 'hours_result'" class="button" to="/mine/hours">查看我的时长</RouterLink>
              <RouterLink v-if="selected.notice_kind === 'appeal_result' || selected.notice_kind === 'hours_result'"
                class="button" to="/mine/feedback">查看本人记录与反馈</RouterLink>
            </template>
            <button v-if="!selected.read_at" :disabled="busy" @click="refreshDetail()">
              标记已读
            </button>
          </div>
          <p v-if="!selected.is_current" class="notice-hint">
            <template v-if="selected.notice_kind === 'result'">这是当时的报名结果<RouterLink class="button compact" to="/registrations">查看我的参与</RouterLink></template>
            <template v-else>这条通知已被同一活动的后续版本替代，可在列表查看最新通知</template>
          </p>
        </section>
        <p v-else>
          未找到可查看的通知
          <RouterLink class="button compact" to="/notices">回到通知列表</RouterLink>
        </p>
      </template>
    </RecordWorkspace>
    <p v-if="feedback" role="status">{{ feedback }}</p>
  </section>
</template>

<style scoped>
.confirm-action { justify-content: center; flex-basis: 100%; margin-block: 8px; }
.row-actions {
  display: flex;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 16px;
}
.state-chip[data-tone='done'] {
  color: #1f7a3d;
}
.state-chip[data-tone='new'] {
  color: #1d4ed8;
}
.state-chip[data-tone='mute'] {
  color: #8a8f99;
}
.state-chip[data-tone='wait'] {
  color: #8a5a00;
}
.inbox-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 24px;
  margin: 0 0 12px;
}
.inbox-tools .section-nav {
  margin: 0;
  border: 0;
}
.inbox-tools .section-nav a {
  gap: 4px;
}
.inbox-tools .search-field {
  width: min(100%, 220px);
}
</style>
