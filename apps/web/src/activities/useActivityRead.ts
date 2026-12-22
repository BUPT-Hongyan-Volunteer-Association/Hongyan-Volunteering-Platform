import { computed, onMounted, onScopeDispose, shallowRef, watch, type InjectionKey } from 'vue';
import { useRoute } from 'vue-router';
import type { Activity, ActivityPage } from '@hongyan/contracts';
import { activityBounds, lastServiceEnd } from '@hongyan/contracts/activity';
import { refreshInterval, onListReturn, onPageReturn } from '@hongyan/ui/onPageReturn';
import { onPageOverflow, usePageRead } from '@hongyan/ui/usePageRead';

export const signupDenied: InjectionKey<(id: string) => void> = Symbol('signup-denied');

// 用响应中的服务器时刻计算下一次状态变化，不依赖设备时钟。
function refreshDelay(rows: Activity[], poll: boolean) {
  let delay = poll ? refreshInterval : Infinity;
  for (const row of rows) {
    if (row.status !== 'published' || !row.state_evaluated_at) continue;
    const now = Date.parse(row.state_evaluated_at);
    const bounds = activityBounds(row.schedule);
    for (const at of [bounds?.start, lastServiceEnd(row.schedule, bounds?.end),
      Date.parse(row.registration_opens_at ?? ''), Date.parse(row.registration_closes_at ?? '')]) {
      if (at !== undefined && at > now) delay = Math.min(delay, at - now);
    }
  }
  return delay;
}

export function useActivityRead(read: (signal: AbortSignal) => Promise<ActivityPage | Activity>) {
  const route = useRoute();
  const list = shallowRef<ActivityPage & { path: string }>();
  const detail = shallowRef<Activity>();
  const changing = computed(() => list.value?.path !== route.fullPath);
  function clear() {
    cancel();
    list.value = detail.value = undefined;
  }
  const { data, loading, error, refresh, clear: cancel } = usePageRead(null, read, clear);
  const load = () => refresh();
  watch(() => route.fullPath, () => {
    detail.value = undefined;
    void load();
  }, { immediate: true });
  onPageOverflow(list);
  onListReturn(list);
  watch(data, (result, _, cleanup) => {
    if (!result) return;
    if ('items' in result) list.value = { ...result, path: route.fullPath };
    else detail.value = result;
    // 时间筛选下，暂时不可见的活动也可能进入结果。管理列表还需跟进审批变化。
    const rows = 'items' in result ? result.items : [result];
    const poll = 'items' in result && !!(route.query.phase || route.query.ongoing || (route.meta.organizer && rows.length));
    const delay = refreshDelay(rows, poll);
    if (!Number.isFinite(delay)) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void load();
    }, Math.min(2147483647, delay + 1));
    cleanup(() => window.clearTimeout(timer));
  }, { flush: 'sync' });

  // 导航途中的聚焦复用在途请求。离开后返回必须重新核对身份和名额。
  let away = false;
  function blur() { away = true; }
  function visibility() { if (document.hidden) blur(); }
  onPageReturn(() => {
    if (away || !loading.value) void load();
    away = false;
  });
  onMounted(() => {
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', visibility);
  });
  onScopeDispose(() => {
    window.removeEventListener('blur', blur);
    document.removeEventListener('visibilitychange', visibility);
  });
  return { list, detail, changing, loading, error, load, clear };
}
