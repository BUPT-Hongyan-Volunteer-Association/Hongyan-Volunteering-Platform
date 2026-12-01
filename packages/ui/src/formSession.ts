import { inject, type InjectionKey } from 'vue';

export type SessionRecovery = 'ready' | 'changed' | 'unavailable';
export const formSessionKey: InjectionKey<{ recover(): Promise<SessionRecovery> }> = Symbol('form-session');

export function useFormSession() {
  return inject(formSessionKey)!;
}
