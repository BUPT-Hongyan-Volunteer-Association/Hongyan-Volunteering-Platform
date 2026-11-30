import { onScopeDispose, watch } from 'vue';

// A job key exists only while the server reports a non-terminal state.
export function useJobPoll(key: () => string | undefined, interval: number,
  read: (id: string, signal: AbortSignal) => Promise<boolean>) {
  let timer: number | undefined, request: AbortController | undefined;
  let failures = 0, disposed = false, again = false;
  function schedule(wait: number) {
    window.clearTimeout(timer);
    if (disposed || !key() || document.hidden || request) return;
    timer = window.setTimeout(refresh, wait);
  }
  async function refresh() {
    window.clearTimeout(timer);
    const id = key();
    if (disposed || !id || document.hidden) return;
    if (request) { again = true; return; }
    const current = new AbortController();
    request = current;
    try {
      const ok = await read(id, current.signal);
      if (!current.signal.aborted) failures = ok ? 0 : Math.min(3, failures + 1);
    } finally {
      request = undefined;
      const wait = again ? 0 : interval * 2 ** failures;
      again = false;
      schedule(wait);
    }
  }
  function visible() {
    window.clearTimeout(timer);
    if (!document.hidden) void refresh();
  }
  watch(key, () => { request?.abort(); failures = 0; schedule(interval); }, { immediate: true, flush: 'sync' });
  document.addEventListener('visibilitychange', visible);
  onScopeDispose(() => {
    disposed = true; window.clearTimeout(timer); request?.abort();
    document.removeEventListener('visibilitychange', visible);
  });
  return refresh;
}
