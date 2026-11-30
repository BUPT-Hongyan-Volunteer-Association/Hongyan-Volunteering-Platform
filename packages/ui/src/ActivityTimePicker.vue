<script setup lang="ts">
import { ElConfigProvider, ElTimePicker } from 'element-plus';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import 'element-plus/es/components/time-picker/style/css';

defineProps<{ modelValue: string; label: string; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();
</script>
<template>
  <ElConfigProvider :locale="zhCn">
    <ElTimePicker
      :model-value="modelValue"
      format="HH:mm"
      value-format="HH:mm"
      :clearable="false"
      :editable="false"
      :save-on-blur="false"
      :aria-label="label"
      :disabled="disabled"
      placeholder="时:分"
      popper-class="activity-clock"
      @update:model-value="(time: string) => time && emit('update:modelValue', time)"
    />
  </ElConfigProvider>
</template>
<style>
.activity-date .el-date-editor {
  width: 7.5rem;
  --el-input-height: var(--date-field-height);
}
.activity-date input.el-input__inner {
  border: 0;
  border-radius: 0;
  padding: 0;
  background: transparent;
  box-shadow: none;
  min-height: 0;
  outline: 0;
}
.activity-clock {
  --el-color-primary: var(--brand);
}
.activity-clock .el-time-spinner__item.is-active {
  color: var(--brand);
  background: var(--surface);
  font-weight: 700;
}
@media (max-width: 700px), (pointer: coarse) {
  .activity-clock .el-time-panel__footer { height: auto; padding: 0 6px; }
  .activity-clock .el-time-panel__btn { min-height: 44px; min-width: 52px; }
}
</style>
