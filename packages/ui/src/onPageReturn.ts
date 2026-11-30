import { onMounted, onScopeDispose } from 'vue';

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
