import { computed, watch, type Ref } from 'vue';
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router';
import { onListReturn, useListEntry } from '@hongyan/ui/onPageReturn';
import { onPageOverflow, pageCount, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';

type Page = { items: { id: string; status: string }[]; page: number; page_size: number; total: number };

export function useReviewQueue<T extends Page>(
  entry: { to: string; query: { status: string } }, status: Ref<string>,
  read: (signal: AbortSignal, page: number) => Promise<T>, denied: (error: unknown) => void,
) {
  const { to: base, query: { status: pending } } = entry;
  const route = useRoute(), router = useRouter();
  const id = computed(() => String(route.params.id ?? ''));
  const page = computed(() => pageNumber(route.query.page));
  const origin = useListEntry();
  const back = computed(() => ({ path: base, query: route.query, state: origin.value }));
  const { data: queue, error: queueError, loading: queueLoading, refresh: loadQueue, clear: clearQueue } =
    usePageRead(null, async signal => {
      const result = await read(signal, page.value);
      const last = pageCount(result);
      return !signal.aborted && id.value && result.page > last ? read(signal, last) : result;
    }, denied);
  const list = computed(() => id.value ? undefined : queue.value);
  onPageOverflow(list);
  onListReturn(list);

  watch([status, page, id], ([filter, number, selected], [oldFilter, oldPage]) => {
    const changed = filter !== oldFilter || (number !== oldPage && queue.value?.page !== number);
    if (changed || (!selected && queue.value?.total !== 0)) void loadQueue();
  }, { immediate: true, flush: 'sync' });

  async function next() {
    if (queueLoading.value) return;
    const from = router.currentRoute.value;
    const index = queue.value?.items.findIndex(item => item.id === id.value) ?? -1;
    await loadQueue(false);
    const fresh = queue.value;
    if (!fresh || queueLoading.value || from !== router.currentRoute.value) return;

    // 办完后后续记录前移。原位置已空时，从本页第一条仍待审的记录继续。
    const available = (row: Page['items'][number]) => row.status === pending && row.id !== id.value;
    const row = fresh.items.slice(Math.max(index, 0)).find(available) ?? fresh.items.find(available);
    const query: LocationQueryRaw = { ...route.query };
    if (fresh.page !== page.value) query.page = fresh.page > 1 ? String(fresh.page) : undefined;
    if (!row) return router.replace({ path: base, query });
    await router.push({ path: base + '/' + row.id, query, state: {
      listOrigin: { returnFocus: 'review-' + row.id, returnTop: origin.value?.returnTop ?? 0 },
    } });
    window.scrollTo(0, 0);
  }
  return { id, page, queue, queueError, queueLoading, loadQueue, clearQueue, back, next };
}
