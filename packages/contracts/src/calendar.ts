export function parseCalendarDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value + 'T') ? date : null;
}

// 业务日按北京时间的半开区间计算。纯日期用 UTC 日历做加减，与客户端所在时区无关。
export const weekdays = '一二三四五六日';
export const weekOffset = (date: Date) => (date.getUTCDay() + 6) % 7;
export function monthDays(date: Date) {
  const end = new Date(date);
  end.setUTCMonth(date.getUTCMonth() + 1, 0);
  return end.getUTCDate();
}
export const dayMs = 24 * 60 * 60 * 1000;
export const timeZone = 'Asia/Shanghai';
const offsetHours = 8;
export const offset = '+' + String(offsetHours).padStart(2, '0') + ':00';
export const startOfDay = (day: string) => Date.parse(day + 'T00:00:00' + offset);

export function localStamp(value: string | number | Date) {
  return new Date(new Date(value).getTime() + offsetHours * 3600_000).toISOString();
}
export const localDate = (value: string | number | Date) => localStamp(value).slice(0, 10);

export function beijingInput(iso: unknown) {
  if (typeof iso !== 'string' || !iso) return '';
  const instant = Date.parse(iso);
  return Number.isFinite(instant) ? localStamp(instant).slice(0, 16) : '';
}

export function beijingISO(value: string) {
  return new Date(value + offset).toISOString();
}

const dateClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
export function localDateTime(value?: string | Date) {
  if (!value) return '—';
  const date = typeof value === 'string' ? new Date(value) : value;
  return Number.isFinite(date.getTime()) ? dateClock.format(date) : '—';
}

export const units = { week: '周', month: '月' } as const;
export type TimeUnit = keyof typeof units;
export const validUnit = (v: unknown): v is TimeUnit =>
  typeof v === 'string' && Object.hasOwn(units, v);
export const validDate = (value: unknown): value is string => parseCalendarDate(value) !== null;

export function dateWindow(date: string, unit: TimeUnit | 'day') {
  const calendar = new Date(date + 'T00:00:00Z');
  let start = startOfDay(date);
  if (unit === 'week') start -= weekOffset(calendar) * dayMs;
  if (unit === 'month') {
    start -= (calendar.getUTCDate() - 1) * dayMs;
    return { start, end: start + monthDays(calendar) * dayMs };
  }
  return { start, end: start + (unit === 'week' ? 7 : 1) * dayMs };
}
export function shiftDate(date: string, unit: TimeUnit, direction: number) {
  const { start, end } = dateWindow(date, unit);
  if (unit === 'month') {
    const first = new Date(localDate(start) + 'T00:00:00Z');
    first.setUTCMonth(first.getUTCMonth() + direction);
    return first.toISOString().slice(0, 10);
  }
  return localDate(start + (end - start) * direction);
}
export function windowLabel(start: number, end: number, unit: TimeUnit) {
  const shortDate = (t: number) =>
    new Date(t).toLocaleDateString('zh-CN', {
      timeZone,
      month: 'long',
      day: 'numeric',
    });
  if (unit === 'month') return localDate(start).slice(0, 7).replace('-', ' 年 ') + ' 月';
  const year = localDate(start).slice(0, 4) + ' 年 ';
  return year + shortDate(start) + ' – ' + shortDate(end - 1);
}
