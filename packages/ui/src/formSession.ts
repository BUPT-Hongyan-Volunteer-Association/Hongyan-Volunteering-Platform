import { inject, type InjectionKey } from 'vue';

export type SessionRecovery = 'ready' | 'changed' | 'unavailable';
export const formSessionKey: InjectionKey<{ recover(): Promise<SessionRecovery> }> = Symbol('form-session');

export function useFormSession() {
  const { recover } = inject(formSessionKey)!;
  async function sessionHint(ready = '会话已更新，请核对后重试') {
    const state = await recover();
    return state === 'ready' ? ready : state === 'unavailable' ? '暂时无法核验会话，请重试' : '';
  }
  return { recover, sessionHint };
}
