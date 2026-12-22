import type { ActivitySchedule } from '@hongyan/contracts/types';
import { serviceDayMilliseconds } from '../activities/schedule.js';
import type { HourInputRow } from './workbook.js';
import { parseCalendarDate } from '@hongyan/contracts/activity';

export { localDate as beijingDay } from '@hongyan/contracts/activity';

type Raw = HourInputRow['service_date'];
const dayMs = 86400000;

// 冻结的预览明细与修复组来自 JSON，版本须能精确对应 PostgreSQL 的正整数列。
export function validScheduleRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

function scaledInteger(raw: Raw, scale: number, maxDigits: number) {
  if (raw?.type !== 'number') return null;
  const parts = /^\+?(\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw.value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const fraction = parts[2] ?? '';
  const digits = (parts[1] + fraction).replace(/^0+/, '');
  if (!digits) return 0;
  let length = digits.length;
  while (digits[length - 1] === '0') length--;
  const significant = digits.slice(0, length);
  const zeros = Number(parts[3] ?? 0) + scale - fraction.length + digits.length - significant.length;
  if (zeros < 0 || significant.length + zeros > maxDigits) return null;
  return Number(significant) * 10 ** zeros;
}

export function hourTenths(raw: Raw) {
  const value = scaledInteger(raw, 1, 4);
  return value && value <= 9999 ? value : null;
}
export const hours = (tenths: number) => (tenths / 10).toFixed(1);
export const normalizeFact = (value: string) => value.replace(/\r\n?/g, '\n').trim();

export function serviceDate(raw: Raw, system: '1900' | '1904'): string | null {
  if (raw?.type === 'number') {
    const serial = scaledInteger(raw, 0, 7);
    if (serial === null || (system === '1900' && (serial === 0 || serial === 60))) return null;
    const base = Date.parse(system === '1904' ? '1904-01-01' : '1899-12-31');
    const date = new Date(base + (serial - Number(system === '1900' && serial > 60)) * dayMs);
    return date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : null;
  }
  if (raw?.type !== 'text' && raw?.type !== 'date') return null;
  const value = raw.type === 'date' ? raw.value.replace(/T00:00:00(?:\.0+)?Z?$/, '') : raw.value;
  return parseCalendarDate(value) ? value : null;
}

export function scheduleCoverage(revisions: readonly { revision: number; schedule: ActivitySchedule }[]) {
  const byRevision = new Map(revisions.map(({ revision, schedule }) => [revision, schedule]));
  const cache = new Map<string, number | null>();
  return (revision: number | null, day: string) => {
    const key = revision + '/' + day;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const schedule = byRevision.get(revision ?? -1);
    const duration = serviceDayMilliseconds(schedule, day);
    // 按日发布只提供日期覆盖，不提供计划服务小时数。
    const coverage = duration > 0 && schedule?.schedule_type === 'date_range' ? null : duration;
    cache.set(key, coverage);
    return coverage;
  };
}
