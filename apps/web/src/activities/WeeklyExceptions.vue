<script setup lang="ts">
import type { ScheduleSlot, WeeklySchedule } from '@hongyan/contracts';
import { beijingInput, beijingISO } from '@hongyan/ui/activityDisplay';
import { fieldValue } from '@hongyan/ui/activityFields';

const props = defineProps<{ schedule: WeeklySchedule; disabled: boolean }>();
const emit = defineEmits<{ change: [patch: Pick<WeeklySchedule, 'excluded_dates' | 'additional_slots'>] }>();
function setDate(index: number, value?: string) {
  const dates = [...(props.schedule.excluded_dates ?? [])];
  if (value === undefined) dates.splice(index, 1);
  else dates[index] = value;
  emit('change', { excluded_dates: dates });
}
function setSlot(index: number, value?: Partial<ScheduleSlot>) {
  const slots = [...(props.schedule.additional_slots ?? [])];
  if (value === undefined) slots.splice(index, 1);
  else slots[index] = { ...(slots[index] ?? { starts_at: '', ends_at: '' }), ...value };
  emit('change', { additional_slots: slots });
}
function input(event: Event) { return (event.target as HTMLInputElement).value; }
function setTime(index: number, key: keyof ScheduleSlot, event: Event) {
  const value = input(event);
  setSlot(index, { [key]: value ? beijingISO(value) : '' });
}
</script>
<template>
  <section class="weekly" aria-label="周期停办与调期">
    <h3>周期停办与调期</h3>
    <p v-for="(rule, i) in schedule.weekly_slots" :key="i">
      {{ fieldValue('weekday', rule.weekday) }}　{{ rule.start_time }} 至 {{ rule.end_day_offset ? '次日 ' : '' }}{{ rule.end_time }}
    </p>
    <p>停办时排除原场次的开始日期。调期时再添加新的服务时段，保存草稿后提交审核。</p>
    <h4>停办日期</h4>
    <p v-if="!schedule.excluded_dates?.length">暂无停办日期</p>
    <div v-for="(date,i) in schedule.excluded_dates" :key="i" class="row">
      <input type="date" :aria-label="'停办日期 ' + (i + 1)" :value="date" required :disabled="disabled" @input="setDate(i, input($event))">
      <button type="button" v-if="!disabled" :aria-label="'移除停办日期 ' + (i + 1)" @click="setDate(i)">移除</button>
    </div>
    <button type="button" v-if="!disabled" @click="setDate(schedule.excluded_dates?.length ?? 0, '')">添加停办日期</button>
    <h4>补充时段（北京时间）</h4>
    <p v-if="!schedule.additional_slots?.length">暂无补充时段</p>
    <div v-for="(slot,i) in schedule.additional_slots" :key="i" class="row">
      <label>开始<input type="datetime-local" :aria-label="'补充时段 ' + (i + 1) + ' 开始'" :value="beijingInput(slot.starts_at)" required :disabled="disabled" @input="setTime(i, 'starts_at', $event)"></label>
      <label>结束<input type="datetime-local" :aria-label="'补充时段 ' + (i + 1) + ' 结束'" :value="beijingInput(slot.ends_at)" required :disabled="disabled" @input="setTime(i, 'ends_at', $event)"></label>
      <button type="button" v-if="!disabled" :aria-label="'移除补充时段 ' + (i + 1)" @click="setSlot(i)">移除</button>
    </div>
    <button type="button" v-if="!disabled" @click="setSlot(schedule.additional_slots?.length ?? 0, {})">添加补充时段</button>
  </section>
</template>
<style scoped>
.weekly { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line); }
h3, h4, p { margin: 6px 0; }
h3, h4 { font-size: 1rem; }
h4 { margin-top: 14px; }
p { color: var(--muted); }
.row { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; margin-bottom: 8px; }
.row label { display: grid; gap: 5px; }
</style>
