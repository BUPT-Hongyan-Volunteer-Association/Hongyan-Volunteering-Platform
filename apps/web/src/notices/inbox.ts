import type { ComputedRef, InjectionKey, ShallowRef } from 'vue';

// Only the mounted, unfiltered inbox may supply the signed-in shell's badge.
export const inboxCountsKey: InjectionKey<ShallowRef<ComputedRef<{ attention: number } | undefined> | undefined>> =
  Symbol('inboxCounts');
