<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import ScheduleDatePicker from './timeline/ScheduleDatePicker.vue';
import { localDate } from '@hongyan/contracts/activity';
const ActivityTimePicker = defineAsyncComponent(() => import('./ActivityTimePicker.vue'));
const props = defineProps<{
  modelValue: string;
  label: string;
  withTime?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();
const day = computed(() => props.modelValue?.slice(0, 10) || '');
const clock = computed(() => props.modelValue?.slice(11, 16) || '');
function select(date: string) {
  emit('update:modelValue', props.withTime ? date + 'T' + (clock.value || '09:00') : date);
}
</script>
<template>
  <div class="activity-date">
    <ScheduleDatePicker
      :date="day || localDate(Date.now())"
      :disabled="disabled"
      :period="day || '选择日期'"
      :label="withTime ? label + '日期' : label"
      @select="select"
    />
    <ActivityTimePicker v-if="withTime" :model-value="clock" :label="label + '时分'" :disabled="disabled || !day"
      @update:model-value="time => emit('update:modelValue', day + 'T' + time)" />
    <button
      v-if="day && !disabled"
      type="button"
      class="quiet clear-date"
      :aria-label="'清除' + label"
      @click="emit('update:modelValue', '')"
    >
      清除
    </button>
  </div>
</template>
<style scoped>
.activity-date {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.activity-date :deep(.date-picker) {
  border: 1px solid var(--field-line);
  min-height: var(--date-field-height);
  font-variant-numeric: tabular-nums;
  font-size: 14px;
  font-weight: 450;
  justify-content: space-between;
  min-width: 8.5em;
}
.clear-date {
  font-size: 12px;
  padding-inline: 4px;
}
</style>
