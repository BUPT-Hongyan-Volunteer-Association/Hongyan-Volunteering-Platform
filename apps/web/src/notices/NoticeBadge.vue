<script setup lang="ts">
import { refreshInterval, onPageReturn } from '@hongyan/ui/onPageReturn';
import { inject, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue';
import { listMyNotices } from '@hongyan/contracts';
import { noAccess } from '@hongyan/ui/usePageRead';

import { denyInbox, inboxCountsKey } from './inbox';

const inbox = inject(inboxCountsKey)!;
const count = ref<number>();
let request: AbortController | undefined;
let timer: number | undefined;

async function refresh(event?: Event) {
  if (document.hidden) return;
  // 收件箱自行响应返回和写入，后台轮询只读计数。
  if (inbox.value && event) return;
  if (!event && request && !request.signal.aborted) return;
  request?.abort();
  const current = new AbortController();
  request = current;
  const deadline = window.setTimeout(() => current.abort(), 30_000);
  try {
    const { data } = await listMyNotices({
      query: { counts_only: true, with_counts: true }, cache: 'no-store',
      signal: current.signal, throwOnError: true,
    });
    if (current.signal.aborted) return;
    const next = data.data.inbox_counts!.attention;
    const changed = count.value !== undefined && next !== count.value;
    count.value = next;
    // 收件箱已在焦点和本人写入时刷新，仅广播后台发现的变化。
    if (changed && !event) window.dispatchEvent(new Event('hongyan-inbox-changed'));
  } catch (error) {
    if (!current.signal.aborted && noAccess(error)) denyInbox();
  } finally {
    window.clearTimeout(deadline);
    if (request === current) request = undefined;
  }
}
watch(inbox, (source) => {
  request?.abort();
  if (!source) void refresh(new Event('scope'));
});
watchEffect(() => {
  const supplied = inbox.value?.value;
  if (supplied) {
    request?.abort();
    count.value = supplied.attention;
  }
});
function denied() {
  request?.abort();
  count.value = 0;
}
function visibility() {
  window.clearInterval(timer);
  if (document.hidden) {
    request?.abort();
    return;
  }
  // Students opening a shared link together should not all poll again at the same instant.
  timer = window.setTimeout(() => {
    void refresh();
    timer = window.setInterval(refresh, refreshInterval);
  }, 45_000 + Math.random() * 15_000);
}
onPageReturn(() => void refresh(new Event('focus')));
onMounted(() => {
  visibility();
  if (!inbox.value) void refresh();
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('hongyan-inbox-denied', denied);
  window.addEventListener('hongyan-notice-updated', refresh);
});
onUnmounted(() => {
  request?.abort();
  window.clearInterval(timer);
  document.removeEventListener('visibilitychange', visibility);
  window.removeEventListener('hongyan-inbox-denied', denied);
  window.removeEventListener('hongyan-notice-updated', refresh);
});
</script>
<template>
  <span v-if="count" class="notice-badge">
    <span aria-hidden="true">{{ count > 99 ? '99+' : count }}</span>
    <span class="sr-only" id="notice-attention-description">有 {{ count }} 条未读或待确认通知</span>
  </span>
</template>
<style scoped>
.notice-badge {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  min-width: 18px;
  padding: 0 5px;
  height: 18px;
  border-radius: 12px;
  color: white;
  background: #b42318;
  font-size: 12px;
  font-weight: 650;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 700px) {
  .notice-badge { position: absolute; top: 1px; left: calc(50% + 4px); }
}
</style>
