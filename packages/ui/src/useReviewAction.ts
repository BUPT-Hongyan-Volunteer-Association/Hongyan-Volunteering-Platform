import { computed, onScopeDispose, ref, watch } from 'vue';
import { ApiError, createCommand, isCsrfMismatch } from '@hongyan/contracts';
import { useFormSession } from './formSession';
import { onPageReturn } from './onPageReturn';
import { message, noAccess } from './usePageRead';

type Review = {
  scope: () => string;
  version: () => number | undefined;
  paused: () => boolean;
  resetDraft?: () => void;
  clear: () => void;
  refresh: () => void;
  conflict: (error: ApiError) => void;
};

export function useReviewAction(review: Review) {
  const { recover } = useFormSession();
  const command = createCommand();
  const reason = ref(''), problem = ref(''), result = ref(''), busy = ref(false);
  const paused = computed(() => busy.value || review.paused());
  let generation = 0, version: number | undefined;

  function resetDraft() {
    command.confirmed();
    reason.value = '';
    review.resetDraft?.();
  }
  function reset() {
    generation++;
    version = undefined;
    busy.value = false;
    problem.value = result.value = '';
    resetDraft();
  }
  // 再次打开同一条也属于新的一次办理。旧请求的成功、失败和 finally 都不能改动新表单。
  watch(review.scope, reset, { flush: 'sync' });
  onScopeDispose(() => { generation++; });
  watch(review.version, next => {
    if (next === undefined) return;
    if (version !== undefined && next !== version) resetDraft();
    version = next;
  }, { flush: 'sync' });
  onPageReturn(() => { if (!busy.value) review.refresh(); });

  function denied(error: unknown) {
    reset();
    review.clear();
    problem.value = message(error);
    if (error instanceof ApiError && error.status === 403)
      window.dispatchEvent(new Event('hongyan-roles-changed'));
  }
  async function submit<T>(send: (command: ReturnType<typeof createCommand>) => Promise<T>, saved: (next: T) => void) {
    if (paused.value) return;
    const turn = generation;
    busy.value = true;
    problem.value = result.value = '';
    try {
      const next = await send(command);
      if (turn !== generation) return;
      command.confirmed();
      saved(next);
    } catch (error) {
      if (turn !== generation) return;
      if (isCsrfMismatch(error)) {
        const session = await recover();
        if (turn !== generation) return;
        if (session !== 'ready') return denied(error);
        problem.value = '会话已恢复，请核对后重新提交';
        review.refresh();
      } else if (noAccess(error)) denied(error);
      else if (error instanceof ApiError && error.status === 409) {
        command.confirmed();
        problem.value = message(error);
        review.conflict(error);
      } else {
        problem.value = error instanceof ApiError && !error.body
          ? '办理结果尚未确认，可用相同内容重试' : message(error);
      }
    } finally {
      if (turn === generation) busy.value = false;
    }
  }
  return { reason, problem, result, busy, paused, submit, denied };
}
