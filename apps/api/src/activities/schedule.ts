import type { ActivitySchedule } from '@hongyan/contracts/types';
import { occurrences } from '@hongyan/contracts/activity';
import { invalid } from '../http.js';

const day = 86_400_000;

export function parseCalendarDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value + 'T') ? date : null;
}

export function* servicePeriods(schedule: ActivitySchedule | undefined, from: number, to: number) {
  if (!schedule) return;
  for (const { slot } of occurrences(schedule, { from, to })) {
    const start = Date.parse(slot.starts_at), end = Date.parse(slot.ends_at);
    if (start < to && end > from) yield { start, end };
  }
}

export function serviceDayMilliseconds(schedule: ActivitySchedule | undefined, serviceDate: string) {
  const from = Date.parse(serviceDate + 'T00:00:00+08:00'), to = from + day;
  let duration = 0;
  for (const { start, end } of servicePeriods(schedule, from, to))
    duration += Math.min(end, to) - Math.max(start, from);
  return duration;
}

export function validateSchedule(schedule: ActivitySchedule) {
  let from = -Infinity,
    until = Infinity;
  if (schedule.schedule_type !== 'continuous') {
    from = Date.parse(schedule.duration_start_date + 'T00:00:00+08:00');
    until = Date.parse(schedule.duration_end_date + 'T00:00:00+08:00') + day;
    if (until <= from) invalid('schedule.duration_end_date', '结束日期不能早于开始日期');
  }
  const segments = [];
  for (const { slot, field } of occurrences(schedule)) {
    const start = Date.parse(slot.starts_at),
      end = Date.parse(slot.ends_at);
    if (!(start < end)) invalid(field, '时段开始必须早于结束');
    if (start < from || end > until) invalid(field, '完整时段须落在活动持续日期内（北京时间）');
    segments.push({ start, end, field });
  }
  if (!segments.length) invalid('schedule', '至少需要一个有效时段');
  segments.sort((a, b) => a.start - b.start);
  for (let i = 1; i < segments.length; i++)
    if (segments[i].start < segments[i - 1].end) invalid(segments[i].field, '服务时段不能重叠');
}
