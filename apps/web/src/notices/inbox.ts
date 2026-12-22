import { onMounted, onScopeDispose, ref, type ComputedRef, type InjectionKey, type ShallowRef } from 'vue';
import { useRoute } from 'vue-router';
import { acknowledgeNotice, ApiError, createCommand, isCsrfMismatch, readNotice, type Notice } from '@hongyan/contracts';
import { useFormSession } from '@hongyan/ui/formSession';
import { onPageReturn } from '@hongyan/ui/onPageReturn';
import { message, noAccess } from '@hongyan/ui/usePageRead';

// Only the mounted, unfiltered inbox may supply the signed-in shell's badge.
export const inboxCountsKey: InjectionKey<ShallowRef<ComputedRef<{ attention: number } | undefined> | undefined>> =
  Symbol('inboxCounts');

export const needsAck = (notice: Notice) => !notice.follow_up_closed && notice.requires_ack && notice.is_current && !notice.acknowledged_at;

export function denyInbox() {
  window.dispatchEvent(new Event('hongyan-inbox-denied'));
  window.dispatchEvent(new Event('hongyan-roles-changed'));
}

export function useNoticeActions(reload: () => void, revoke: () => void, updated: (ackId?: string) => void) {
  const route = useRoute();
  const readCommand = createCommand(), ackCommand = createCommand();
  const { recover } = useFormSession();
  const busy = ref(false), feedback = ref('');
  let active = true;
  async function sessionHint() {
    const state = await recover();
    return state === 'ready' ? '会话已更新，请核对后重试'
      : state === 'unavailable' ? '暂时无法核验会话，请重试' : '';
  }
  async function markRead(notice: Notice, signal: AbortSignal) {
    if (notice.read_at || signal.aborted) return notice;
    const id = notice.id;
    try {
      const read = await readNotice({
        path: { id }, headers: readCommand.headers('read_notice', id, {}), signal, throwOnError: true,
      });
      if (!signal.aborted) {
        readCommand.confirmed();
        feedback.value = '';
        window.dispatchEvent(new Event('hongyan-notice-updated'));
        return { ...notice, ...read.data.data };
      }
    } catch (e) {
      if (signal.aborted) return notice;
      if (noAccess(e) && !isCsrfMismatch(e)) throw e;
      const hint = isCsrfMismatch(e) ? await sessionHint() : message(e);
      if (!signal.aborted) feedback.value = hint;
    }
    return notice;
  }
  function receiptChanged(id: string) {
    window.dispatchEvent(new CustomEvent('hongyan-notice-updated', { detail: id }));
  }
  async function ack(notice: Notice) {
    if (busy.value) return;
    const origin = route.fullPath, id = notice.id;
    busy.value = true;
    feedback.value = '';
    try {
      await acknowledgeNotice({
        path: { id }, headers: ackCommand.headers('acknowledge_notice', id, {}), throwOnError: true,
      });
      ackCommand.confirmed();
      if (active && route.fullPath === origin) feedback.value = '已确认收到，负责人可在回执里看到';
      receiptChanged(id);
    } catch (e) {
      if (!active) return;
      if (noAccess(e) && !isCsrfMismatch(e)) return denyInbox();
      const hint = isCsrfMismatch(e) ? await sessionHint() : message(e);
      if (active && route.fullPath === origin) {
        feedback.value = hint;
        if (e instanceof ApiError && e.status === 409) receiptChanged(id);
      }
    } finally { busy.value = false; }
  }
  function denied() {
    feedback.value = '';
    revoke();
  }
  onScopeDispose(() => { active = false; });
  onInboxEvents(reload, denied, updated);
  return { busy, feedback, markRead, ack };
}

export function onInboxEvents(reload: () => void, denied: () => void, updated: (ackId?: string) => void = reload) {
  const update = (event: Event) => updated((event as CustomEvent<string>).detail);
  onPageReturn(reload);
  onMounted(() => {
    window.addEventListener('hongyan-inbox-denied', denied);
    window.addEventListener('hongyan-inbox-changed', reload);
    window.addEventListener('hongyan-notice-updated', update);
  });
  onScopeDispose(() => {
    window.removeEventListener('hongyan-inbox-denied', denied);
    window.removeEventListener('hongyan-inbox-changed', reload);
    window.removeEventListener('hongyan-notice-updated', update);
  });
}
