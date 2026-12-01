<script setup lang="ts">
import { inject, onScopeDispose, ref, watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate, type RouteLocationNormalized } from 'vue-router';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import { formLeaveKey } from './formLeave';

const props = defineProps<{
  dirty: boolean;
  submitting?: boolean;
  changesForm: (to: RouteLocationNormalized, from: RouteLocationNormalized) => boolean;
}>();
const dialog = ref<InstanceType<typeof ConfirmAction>>();
const logoutCheck = inject(formLeaveKey)!;
let resolveLeave: ((allowed: boolean) => void) | undefined;
function settle(allowed: boolean) {
  resolveLeave?.(allowed);
  resolveLeave = undefined;
}
function check() {
  if (!props.dirty && !props.submitting) return true;
  // A newer navigation owns the pending decision.
  settle(false);
  return new Promise<boolean>(resolve => {
    resolveLeave = resolve;
    dialog.value?.showModal();
  });
}
function confirm() {
  settle(true);
  dialog.value?.close();
}
function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = '';
}
watch(() => props.dirty || props.submitting, (active, _, cleanup) => {
  if (!active) {
    if (resolveLeave) confirm();
    return;
  }
  window.addEventListener('beforeunload', preventUnload);
  cleanup(() => window.removeEventListener('beforeunload', preventUnload));
}, { immediate: true });
logoutCheck.value = check;
onBeforeRouteLeave(check);
onBeforeRouteUpdate((to, from) => !props.changesForm(to, from) || check());
onScopeDispose(() => {
  if (logoutCheck.value === check) logoutCheck.value = undefined;
  settle(false);
});
</script>
<template>
  <ConfirmAction ref="dialog"
    :title="submitting ? '正在提交，确定离开？' : '放弃未保存的内容？'"
    :description="submitting ? '请求已经发出，离开后仍可能提交成功。请返回列表核对结果。' : '确认放弃后，本次填写的内容将被清除。'"
    :dismiss-label="submitting ? '继续等待' : '继续编辑'" :confirm-label="submitting ? '确认离开' : '确认放弃'"
    :danger="!submitting" @confirm="confirm" @close="settle(false)" />
</template>
