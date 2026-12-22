<script setup lang="ts">
import './notices.css';
import { computed, ref } from 'vue';
import { listMyNotices } from '@hongyan/contracts';
import { localDateTime } from '@hongyan/ui/activityDisplay';
import { usePageRead } from '@hongyan/ui/usePageRead';
import Pager from '@hongyan/ui/Pager.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import { denyInbox, needsAck, useNoticeActions } from './inbox';

const props = defineProps<{ activityId: string; pendingCount?: number }>();
const emit = defineEmits<{ stale: []; result: [message: string] }>();
// 收起时只查数量。确认后收起，避免把下一条也标为已读。
const page = ref(0);
let openedId: string | undefined;
const { busy, feedback, ack, markRead } = useNoticeActions(
  () => void refresh(),
  () => {
    clear();
    error.value = '当前身份无法读取通知';
  },
  ackId => {
    if (!ackId) return;
    emit('result', feedback.value);
    if (page.value) page.value = 0;
    else void refresh();
  },
);
const { data, loading, error, refresh, clear } = usePageRead(page, async signal => {
  if (!page.value && props.pendingCount !== undefined) return;
  const { data } = await listMyNotices({
    query: {
      activity_id: props.activityId, unacknowledged_only: true,
      ...(page.value ? { page: page.value, page_size: 1 } : { counts_only: true }),
    },
    signal, throwOnError: true,
  });
  if (signal.aborted) return;
  const { total, items: [row] } = data.data;
  if (!page.value) return { total };
  if (props.pendingCount !== undefined && total !== props.pendingCount) emit('stale');
  // 返回页面时若该位置已换成另一条，先收起，等本人重新打开。
  if (!row || (openedId && openedId !== row.id)) {
    page.value = 0;
    return;
  }
  openedId = row.id;
  const notice = await markRead(row, signal);
  if (needsAck(notice)) return { total, notice };
  if (!signal.aborted) { page.value = 0; emit('stale'); }
}, denyInbox);
const count = computed(() => data.value?.total ?? props.pendingCount);
function show(next: number) {
  openedId = undefined;
  feedback.value = '';
  page.value = next;
}
</script>

<template>
  <section v-if="count || feedback || error || (loading && page)" class="pending" aria-label="本活动待确认通知">
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重读通知</button></p>
    <p v-else-if="loading" role="status">正在读取通知…</p>
    <template v-else-if="count">
      <div class="page-actions">
        <strong v-if="pendingCount === undefined"><UiIcon name="Bell" />本活动有 {{ count }} 条通知待确认</strong>
        <strong v-else><UiIcon name="Bell" />请查看并确认通知</strong>
        <button class="compact" :aria-expanded="!!page" :disabled="busy" @click="show(page ? 0 : 1)">
          {{ page ? '收起通知' : '展开通知' }}
        </button>
        <RouterLink v-if="pendingCount === undefined" :to="{ path: '/notices', query: { pending: '1', activity_id: activityId } }">查看通知列表</RouterLink>
      </div>
      <template v-if="data?.notice">
        <h2>{{ data.notice.title }}</h2>
        <div class="meta-line">第 {{ data.notice.information_version }} 版 · {{ localDateTime(data.notice.published_at) }} 发布</div>
        <p class="notice-body">{{ data.notice.body }}</p>
        <div class="page-actions">
          <button class="primary" :disabled="busy" @click="ack(data.notice)">确认收到</button>
          <button v-if="!data.notice.read_at" :disabled="busy" @click="refresh()">标记已读</button>
          <Pager v-if="data.total > 1" :inert="busy" :page="page" :size="1" :total="data.total" @change="show" />
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.pending {
  margin-top: 16px;
  padding: 12px 16px;
  background: var(--surface);
  border-left: 3px solid var(--brand);
  overflow-wrap: anywhere;
}
.pending strong { display: flex; align-items: center; gap: 6px; }
.pending a { font-size: 14px; display: inline-flex; align-items: center; min-height: 44px; }
.pending h2 { margin: 12px 0 4px; font-size: 17px; }
.pending p { margin-block: 8px; }
</style>
