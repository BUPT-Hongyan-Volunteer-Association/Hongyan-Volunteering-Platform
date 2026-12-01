import type { InjectionKey, ShallowRef } from 'vue';

export type ConfirmFormLeave = () => boolean | Promise<boolean>;
export const formLeaveKey: InjectionKey<ShallowRef<ConfirmFormLeave | undefined>> = Symbol('form-leave');
