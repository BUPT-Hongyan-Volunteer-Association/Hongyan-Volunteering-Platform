import { dayMs, startOfDay } from '@hongyan/contracts/calendar';
import type { ActivitySchedule } from '@hongyan/contracts/types';
import { occurrences, serviceWindow } from '@hongyan/contracts/activity';
import { invalid } from '../http.js';

export function* servicePeriods(schedule: ActivitySchedule | undefined, from: number, to: number) {
  if (!schedule) return;
  for (const { slot } of occurrences(schedule, { from, to })) {
    const start = Date.parse(slot.starts_at), end = Date.parse(slot.ends_at);
    if (start < to && end > from) yield { start, end };
  }
}

export function serviceDayMilliseconds(schedule: ActivitySchedule | undefined, serviceDate: string) {
  const from = startOfDay(serviceDate), to = from + dayMs;
  let duration = 0;
  for (const { start, end } of servicePeriods(schedule, from, to))
    duration += Math.min(end, to) - Math.max(start, from);
  return duration;
}

export function validateSchedule(schedule: ActivitySchedule) {
  const bounds = schedule.schedule_type === 'continuous' ? undefined : serviceWindow(schedule);
  if (bounds && bounds.end <= bounds.start) invalid('schedule.duration_end_date', '结束日期不能早于开始日期');
  const segments = [];
  for (const { slot, field } of occurrences(schedule)) {
    const start = Date.parse(slot.starts_at),
      end = Date.parse(slot.ends_at);
    if (!(start < end)) invalid(field, '时段开始必须早于结束');
    if (bounds && (start < bounds.start || end > bounds.end)) invalid(field, '完整时段须落在活动持续日期内（北京时间）');
    segments.push({ start, end, field });
  }
  if (!segments.length) invalid('schedule', '至少需要一个有效时段');
  segments.sort((a, b) => a.start - b.start);
  for (let i = 1; i < segments.length; i++)
    if (segments[i].start < segments[i - 1].end) invalid(segments[i].field, '服务时段不能重叠');
}
