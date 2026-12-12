import { onMounted, onScopeDispose, watch, type WatchSource } from 'vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';

// 显式返回由详情页标记原行。浏览器后退时，Vue Router 的 forward 指向刚离开的入口。
export function onListReturn(source: WatchSource<unknown>) {
  onBeforeRouteLeave(to => { to.meta.listTop = window.scrollY; });
  const { returnFocus, returnTop, forward, scroll } = window.history.state ?? {};
  if (!returnFocus && !forward) return;
  watch(source, data => {
    if (!data || document.activeElement?.closest('main')) return;
    const previous = forward && Array.from(document.querySelectorAll<HTMLAnchorElement>('main a[id]'))
      .find(link => link.getAttribute('href') === forward);
    const entry = previous || (typeof returnFocus === 'string' && document.getElementById(returnFocus));
    if (!entry) return;
    const top = previous ? scroll?.top : returnTop;
    if (typeof top === 'number') window.scrollTo(0, top);
    entry.focus({ preventScroll: true });
    entry.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, { once: true, flush: 'post' });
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
