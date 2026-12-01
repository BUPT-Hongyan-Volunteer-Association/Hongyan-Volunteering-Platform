<script setup lang="ts">
import { ref } from 'vue';
import ConfirmAction from './ConfirmAction.vue';

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{ dirty: boolean; disabled?: boolean; label?: string }>(), { label: '取消' });
const emit = defineEmits<{ discard: [] }>();
const dialog = ref<InstanceType<typeof ConfirmAction>>();

function requestDiscard() {
  if (props.dirty) dialog.value?.showModal();
  else emit('discard');
}
function discard() {
  dialog.value?.close();
  emit('discard');
}
</script>

<template>
  <button v-bind="$attrs" type="button" :disabled="disabled" @click="requestDiscard">{{ label }}</button>
  <ConfirmAction ref="dialog" title="放弃未保存的内容？" description="确认放弃后，本次填写的内容将被清除。"
    dismiss-label="继续编辑" confirm-label="确认放弃" :disabled="disabled" @confirm="discard" />
</template>
