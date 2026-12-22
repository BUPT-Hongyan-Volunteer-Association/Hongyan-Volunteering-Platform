import { nextTick, type Ref, onMounted, onScopeDispose, shallowRef, watch, type WatchSource } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, type RouteLocationNormalized } from 'vue-router';

// 弹窗关闭后，等待触发按钮重新参与布局再还原焦点。
export async function restoreFocus(opener: Ref<HTMLElement | undefined>) {
  await nextTick();
  if (opener.value?.getClientRects().length) opener.value.focus();
}

// 页面可见时按分钟校时，报名窗口等更近的业务边界会提前触发读取。
export const refreshInterval = 60_000;

type ListOrigin = { returnFocus: string; returnTop: number; returnLeft?: number };

function listEntry(path: string) {
  return Array.from(document.querySelectorAll<HTMLAnchorElement>('main a[id]'))
    .find(link => link.getAttribute('href') === path && link.getClientRects().length);
}

// 显式返回由详情页标记原行。浏览器后退时，Vue Router 的 forward 指向刚离开的入口。
export function onListReturn(source: WatchSource<unknown>) {
  function remember(to: RouteLocationNormalized, from: RouteLocationNormalized) {
    if (to.path === from.path || window.history.state?.current !== from.fullPath) return;
    to.meta.listTop = window.scrollY;
    const entry = listEntry(to.fullPath);
    if (!entry) return;
    const returnLeft = entry.closest('.scroll-table')?.scrollLeft;
    to.meta.listOrigin = { returnFocus: entry.id, returnTop: window.scrollY, returnLeft };
    // 浏览器后退只恢复文档滚动，表格的横向位置保留在目录本身的历史记录。
    if (returnLeft !== undefined) window.history.replaceState({ ...window.history.state, returnLeft }, '');
  }
  onBeforeRouteLeave(remember);
  onBeforeRouteUpdate(remember);
  const route = useRoute();
  // 同一组件可从详情切回队列。每次进入只在首个有数据的渲染后恢复一次。
  let origin = window.history.state;
  watch(() => route.path, () => { origin = window.history.state; }, { flush: 'sync' });
  watch(source, data => {
    if (!data || !origin) return;
    const { returnFocus, returnTop, returnLeft, forward, scroll } = origin;
    origin = undefined;
    if ((!returnFocus && !forward) || document.activeElement?.closest('main')) return;
    const previous = forward && listEntry(forward);
    const entry = previous || (typeof returnFocus === 'string' && document.getElementById(returnFocus));
    const top = previous ? scroll?.top : returnTop;
    if (typeof top === 'number') window.scrollTo(0, top);
    if (!entry || !entry.getClientRects().length) return;
    if (typeof returnLeft === 'number') entry.closest('.scroll-table')?.scrollTo({ left: returnLeft });
    entry.focus({ preventScroll: true });
    entry.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, { flush: 'post' });
}

// 目录和详情可能共用同一路由组件。只记录真实的列表入口，分区切换沿用该次访问的位置。
export function useListEntry() {
  const route = useRoute();
  const origin = shallowRef<ListOrigin>();
  watch(() => route.path, () => {
    const listOrigin = route.meta.listOrigin as ListOrigin | undefined;
    origin.value = listOrigin ?? window.history.state?.listOrigin;
    if (!listOrigin) return;
    window.history.replaceState({ ...window.history.state, listOrigin }, '');
    window.scrollTo(0, 0);
  }, { immediate: true, flush: 'post' });
  return origin;
}

export function useListOrigin() {
  const { listTop } = useRoute().meta;
  if (typeof listTop !== 'number') return;
  onMounted(() => window.scrollTo(0, 0));
  return listTop;
}

// Focus and visibility often change in the same transition; read once when the page is visible.
export function onPageReturn(read: () => void) {
  let lastType = '', lastTime = -Infinity;
  function schedule(event: Event) {
    if (document.hidden) { lastTime = -Infinity; return; }
    const now = performance.now();
    if (lastType !== event.type && now - lastTime < 80) return;
    lastType = event.type; lastTime = now;
    read();
  }
  onMounted(() => {
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
  });
  onScopeDispose(() => {
    window.removeEventListener('focus', schedule);
    document.removeEventListener('visibilitychange', schedule);
  });
}
