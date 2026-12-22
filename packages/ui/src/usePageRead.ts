import { pageSize } from '@hongyan/contracts/fields';
import { onScopeDispose, ref, shallowRef, watch, type WatchSource } from 'vue';
import { useRouter } from 'vue-router';
import { ApiError } from '@hongyan/contracts';

// 同类页面采用一致的每页条数。服务端上限改变时，选择器和摘要列表一起收缩。
const rows = (size: number) => Math.max(pageSize.minimum, Math.min(size, pageSize.maximum));
export const listSize = { picker: rows(8), summary: rows(10), review: rows(15) };
export const message = (error: unknown) =>
  error instanceof Error ? error.message : '未能读取数据，请重试';
export const noAccess = (error: unknown) =>
  error instanceof ApiError && [401, 403, 404].includes(error.status ?? 0);
export function pageCount(page: { total: number; page_size: number }) {
  return Math.max(1, Math.ceil(page.total / page.page_size));
}

export function onPageOverflow(
  source: WatchSource<{ page: number; total: number; page_size: number } | undefined>,
  target: string | ((page: number) => void) = 'page',
) {
  const router = useRouter();
  watch(source, result => {
    if (!result) return;
    const last = pageCount(result);
    if (result.page <= last) return;
    if (typeof target === 'function') return target(last);
    void router.replace({ query: {
      ...router.currentRoute.value.query, [target]: last > 1 ? String(last) : undefined,
    } });
  });
}

export function pageNumber(raw: unknown) {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : 1;
}

export function usePageRead<T>(
  source: WatchSource | null,
  read: (signal: AbortSignal) => Promise<T>,
  denied?: (reason: unknown) => void,
  { keepPrevious = false } = {},
) {
  const data = shallowRef<T>(),
    error = ref(''),
    loading = ref(false);
  let active: AbortController | undefined;
  let disposed = false;
  function clear() {
    active?.abort();
    data.value = undefined;
    loading.value = false;
  }
  async function refresh(clearData = true) {
    if (disposed) return;
    active?.abort();
    const current = new AbortController();
    active = current;
    if (clearData) data.value = undefined;
    loading.value = true;
    error.value = '';
    try {
      const result = await read(current.signal);
      if (!current.signal.aborted) data.value = result;
    } catch (reason) {
      if (!current.signal.aborted) {
        data.value = undefined;
        error.value = message(reason);
        if (noAccess(reason)) denied?.(reason);
      }
    } finally {
      if (!current.signal.aborted) loading.value = false;
    }
  }
  if (source) watch(source, () => void refresh(!keepPrevious), { immediate: true, flush: 'sync' });
  onScopeDispose(() => {
    disposed = true;
    active?.abort();
  });
  return { data, error, loading, refresh, clear };
}
