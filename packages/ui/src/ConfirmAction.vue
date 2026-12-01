<script setup lang="ts">
import { onMounted, ref, useId } from 'vue';

const props = withDefaults(defineProps<{
  title: string;
  description: string;
  confirmLabel: string;
  dismissLabel?: string;
  busy?: boolean;
  busyLabel?: string;
  disabled?: boolean;
  danger?: boolean;
  autoOpen?: boolean;
  discardChanges?: boolean;
  error?: string;
}>(), { dismissLabel: '取消', busyLabel: '正在提交…', danger: true });
const emit = defineEmits<{ confirm: []; close: [] }>();
const dialog = ref<HTMLDialogElement>();
const discardDialog = ref<{ showModal(): void; close(): void }>();
const id = useId();

function showModal() { dialog.value?.showModal(); }
function close() {
  discardDialog.value?.close();
  dialog.value?.close();
}
function requestDismiss() {
  if (props.busy) return;
  if (props.discardChanges) discardDialog.value?.showModal();
  else close();
}
function confirm() {
  if (dialog.value?.open && !props.busy && !props.disabled) emit('confirm');
}
onMounted(() => { if (props.autoOpen) showModal(); });
defineExpose({ showModal, close });
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" :aria-labelledby="id + '-title'" :aria-describedby="id + '-description'"
      @cancel.prevent="requestDismiss" @close="emit('close')">
      <form @submit.prevent="confirm">
        <h2 :id="id + '-title'">{{ title }}</h2>
        <p :id="id + '-description'">{{ description }}</p>
        <slot />
        <p v-if="error" role="alert">{{ error }}</p>
        <div class="page-actions">
          <button type="button" autofocus :disabled="busy" @click="requestDismiss">{{ dismissLabel }}</button>
          <button type="submit" :class="danger ? 'danger' : 'primary'" :disabled="busy || disabled">
            {{ busy ? busyLabel : confirmLabel }}
          </button>
        </div>
      </form>
    </dialog>
  </Teleport>
  <ConfirmAction v-if="discardChanges" ref="discardDialog" title="放弃未保存的内容？"
    description="离开后，本次填写的内容将丢失。" dismiss-label="继续编辑" confirm-label="确认放弃" @confirm="close" />
</template>

<style scoped>
dialog { max-width: min(28rem, 90vw); max-height: 90dvh; padding: 20px; border: 1px solid var(--line); border-radius: var(--radius); color: var(--ink); }
dialog::backdrop { background: #17243a55; }
h2 { margin-top: 0; }
p { overflow-wrap: anywhere; white-space: pre-line; }
.page-actions { justify-content: flex-end; margin-top: 16px; }
button.danger { background: var(--danger); border-color: var(--danger); color: white; }
button.danger:enabled:hover { background: #802a20; border-color: #802a20; }
</style>
