import { dayMs, localDate, localStamp, offset, startOfDay, weekdays } from '@hongyan/contracts/calendar';
import { campusDirectory } from '@hongyan/contracts/fields';
import type { Profile, Activity, ActivityInput, ItemInventory, RegistrationItem, ActivitySchedule, ScheduleSlot, DateRangeSchedule, Registration, RegistrationDecision, WeeklySlot } from './generated/types.gen.js';

export function optionalStudentId(actor: Profile) {
  return actor.roles.some(role => role === 'student' || role === 'organizer') ? actor.student?.id : undefined;
}

// 公开活动与历史档案的可见范围由业务规则确定。新增状态须明确选择是否公开。
export const publicActivityStatuses = ['published', 'completed', 'cancelled'] satisfies Activity['status'][];
export const isPublicActivityStatus = (value: unknown) => publicActivityStatuses.some(status => status === value);

export function isUnpublishedDraft(activity: Pick<Activity, 'status' | 'published_revision'>) {
  return activity.published_revision == null && activity.status === 'draft';
}

export const activeRegistrationStatuses: Registration['status'][] = ['submitted', 'waitlisted', 'accepted'];

export const registrationLabels: Record<Registration['status'], string> = {
  accepted: '已录取',
  submitted: '已提交，待审核',
  waitlisted: '候补中',
  rejected: '未录取',
  withdrawn: '已撤回',
  exited: '已退出',
};

export function canChangeRegistration(status: string, decision: RegistrationDecision['decision']) {
  return ['submitted', 'waitlisted', 'rejected'].includes(status) && status !== decision;
}

// 多岗或多时段可由同一人报名，合计名额按报名项计算。
export const capacityUnit = (activity?: Pick<ActivityInput, 'registration_mode'>) =>
  activity?.registration_mode === 'batch' ? '人次' : '人';

type Capacity = Pick<ItemInventory, 'capacity' | 'waitlist_capacity' | 'accepted_count' | 'waitlisted_count' | 'active_count'>;
type Target = RegistrationDecision['decision'] | 'submitted';
const emptySelection = { count: 0, accepted: 0, waitlisted: 0, active: 0 };

/** 按报名项统计变更前的占位。待处理转录取或候补不再占一份有效报名。 */
export function selectedByItem(rows: readonly { item_id?: string; status?: string }[]) {
  const groups = new Map<string | undefined, typeof emptySelection>();
  for (const row of rows) {
    const group = groups.get(row.item_id) ?? { ...emptySelection };
    group.count++;
    if (row.status === 'accepted') group.accepted++;
    if (row.status === 'waitlisted') group.waitlisted++;
    if (activeRegistrationStatuses.some(status => status === row.status)) group.active++;
    groups.set(row.item_id, group);
  }
  return groups;
}

export function registrationCapacity(pool: Capacity, selected = emptySelection) {
  const accepted = pool.capacity - pool.accepted_count;
  const waitlisted = pool.waitlist_capacity - pool.waitlisted_count;
  const active = pool.capacity + pool.waitlist_capacity - pool.active_count;
  function conflict(target: Target = 'submitted') {
    if (target === 'rejected') return '';
    if (accepted + selected.accepted < (target === 'accepted' ? selected.count : 0)) return '录取名额不足';
    if (waitlisted + selected.waitlisted < (target === 'waitlisted' ? selected.count : 0)) return '候补名额不足';
    if (active + selected.active < selected.count) return '报名已满';
    return '';
  }
  return { accepted, waitlisted, active, conflict };
}

// 有明确时段的报名按服务先后展示。同一时刻及未设时段的项目沿用负责人的编排。
export function registrationsBySchedule<T extends { item_id?: string }>(rows: T[], items?: RegistrationItem[]) {
  if (rows.length < 2 || !items?.length) return rows;
  const ordered = [...items].sort((a, b) =>
    (a.starts_at ? Date.parse(a.starts_at) : Infinity) - (b.starts_at ? Date.parse(b.starts_at) : Infinity));
  const rank = new Map(ordered.map((item, index) => [item.id, index]));
  const order = (row: T) => rank.get(row.item_id ?? '') ?? items.length;
  return [...rows].sort((a, b) => order(a) - order(b));
}

export function sameRegistrationItem(before: RegistrationItem, after: RegistrationItem) {
  const instant = (value?: string) => value ? Date.parse(value) : null;
  return before.id === after.id && before.role === after.role
    && instant(before.starts_at) === instant(after.starts_at) && instant(before.ends_at) === instant(after.ends_at);
}

type SelectionRules = Pick<ActivityInput, 'allow_multiple_roles' | 'allow_multiple_slots'>;

// Check the selected batch on its own, or with one more candidate from the form.
export function createSelectionCheck(config: SelectionRules, selected: readonly RegistrationItem[]) {
  if (!config.allow_multiple_roles && !config.allow_multiple_slots)
    return (extra?: RegistrationItem) => selected.length + (extra ? 1 : 0) > 1 ? '本活动限报一个报名项' : '';
  if (config.allow_multiple_roles && config.allow_multiple_slots) return () => '';
  const key = !config.allow_multiple_roles
    ? (item: RegistrationItem) => item.role ? item.role.trim() : undefined
    : (item: RegistrationItem) => item.starts_at && item.ends_at
      ? Date.parse(item.starts_at) + '/' + Date.parse(item.ends_at) : undefined;
  const selectedKeys = new Set(selected.map(key));
  selectedKeys.delete(undefined);
  const reason = !config.allow_multiple_roles ? '本活动限报一个岗位' : '本活动限报一个时段';
  return (extra?: RegistrationItem) => {
    const candidate = extra && key(extra);
    return selectedKeys.size > 1 || (selectedKeys.size === 1 && candidate !== undefined && !selectedKeys.has(candidate)) ? reason : '';
  };
}

export function selectionRestriction(config: SelectionRules, items: readonly RegistrationItem[]) {
  return createSelectionCheck(config, items)();
}

type Campus = { aliases?: readonly string[]; includes?: readonly string[] };
const campusRules: Record<string, Campus> = campusDirectory;
export const campuses = Object.keys(campusRules);
const campusAliases = new Map(Object.entries(campusRules).flatMap(([name, rule]) =>
  (rule.aliases ?? []).map(alias => [alias, name] as const)));
export function campusName(value = '') {
  return campusAliases.get(value) ?? value;
}
export function campusValues(filter: string) {
  return [...new Set([filter, ...campuses, ...campusAliases.keys()])].filter(value => matchesCampus(value, filter));
}
export function matchesCampus(value: string | undefined, filter: string) {
  const name = campusName(value), selected = campusName(filter);
  return name === selected || campusRules[name]?.includes?.includes(selected) === true;
}

export function weeklySlotText(slot: WeeklySlot) {
  return '每周' + weekdays[slot.weekday - 1] + ' ' + slot.start_time + '–' +
    (slot.end_day_offset ? '次日 ' : '') + slot.end_time;
}

export function serviceSlotText(start: string, end: string, shownDate?: string) {
  const first = localStamp(start), last = localStamp(end);
  const date = first.slice(0, 10);
  const prefix = date === shownDate ? '' : date + ' ';
  if (first.endsWith('T00:00:00.000Z') && Date.parse(end) - Date.parse(start) === dayMs)
    return prefix + '全天';
  const from = prefix + first.slice(11, 16);
  return date === last.slice(0, 10)
    ? from + '–' + last.slice(11, 16)
    : from + ' 至 ' + last.slice(0, 16).replace('T', ' ');
}

export function registrationItemLabel(item: Pick<RegistrationItem, 'role' | 'starts_at' | 'ends_at'>) {
  const slot = item.starts_at && item.ends_at && serviceSlotText(item.starts_at, item.ends_at);
  return [item.role, slot].filter(Boolean).join(' · ');
}

type ServiceDates = Pick<DateRangeSchedule, 'duration_start_date' | 'duration_end_date'>;

export function serviceDates(schedule?: ActivitySchedule | ServiceDates): ServiceDates {
  if (!schedule) return {};
  if ('starts_at' in schedule) {
    return {
      duration_start_date: localDate(schedule.starts_at),
      duration_end_date: localDate(Date.parse(schedule.ends_at) - 1),
    };
  }
  return { duration_start_date: schedule.duration_start_date, duration_end_date: schedule.duration_end_date };
}

export function serviceDateText(schedule?: ActivitySchedule | ServiceDates) {
  const { duration_start_date: first, duration_end_date: last } = serviceDates(schedule);
  if (!first || !last) return '日期待定';
  return first === last ? first : first + ' 至 ' + last;
}

export function serviceWindow(schedule?: ActivitySchedule | ServiceDates) {
  const { duration_start_date: first, duration_end_date: last } = serviceDates(schedule);
  if (!first || !last) return undefined;
  return { start: startOfDay(first), end: startOfDay(last) + dayMs };
}

/** 整项活动的办理边界，日期范围包括结束日全天。 */
export function activityBounds(schedule?: ActivitySchedule) {
  if (schedule?.schedule_type === 'continuous')
    return { start: Date.parse(schedule.starts_at), end: Date.parse(schedule.ends_at) };
  return serviceWindow(schedule);
}

export function* occurrences(
  schedule: ActivitySchedule,
  weeklyWindow?: { from: number; to?: number },
): Generator<{ slot: ScheduleSlot; field: string }> {
  if (schedule.schedule_type === 'date_range') {
    const { duration_start_date: start, duration_end_date: end } = schedule;
    if (start && end)
      yield {
        field: 'schedule',
        slot: {
          starts_at: start + 'T00:00:00' + offset,
          ends_at: new Date(startOfDay(end) + dayMs).toISOString(),
        },
      };
    return;
  }
  if (schedule.schedule_type === 'continuous') {
    yield { slot: schedule, field: 'schedule' };
    return;
  }
  if (schedule.schedule_type === 'custom') {
    for (const [i, slot] of schedule.slots.entries()) yield { slot, field: 'schedule.slots.' + i };
    return;
  }
  for (const [i, slot] of (schedule.additional_slots ?? []).entries())
    yield { slot, field: 'schedule.additional_slots.' + i };
  let firstDay = Date.parse(schedule.duration_start_date);
  let lastDay = Date.parse(schedule.duration_end_date);
  if (weeklyWindow) {
    // 周规则允许次日结束，窗口首日需一并检查前一天开始的服务。
    firstDay = Math.max(firstDay, Date.parse(localDate(weeklyWindow.from)) - dayMs);
    if (weeklyWindow.to !== undefined)
      lastDay = Math.min(lastDay, Date.parse(localDate(weeklyWindow.to - 1)));
  }
  const excluded = new Set(schedule.excluded_dates);
  for (let t = firstDay; t <= lastDay; t += dayMs) {
    const date = new Date(t);
    const localDay = date.toISOString().slice(0, 10);
    if (excluded.has(localDay)) continue;
    for (const [i, rule] of schedule.weekly_slots.entries()) {
      if (rule.weekday !== (date.getUTCDay() || 7)) continue;
      const endDay = new Date(t + rule.end_day_offset * dayMs).toISOString().slice(0, 10);
      yield {
        field: 'schedule.weekly_slots.' + i,
        slot: {
          starts_at: localDay + 'T' + rule.start_time + offset,
          ends_at: endDay + 'T' + rule.end_time + offset,
        },
      };
    }
  }
}

/** 最后一次实际服务的结束时刻。周期停办、补场和跨日时段均参与计算。 */
export function lastServiceEnd(schedule?: ActivitySchedule, boundsEnd?: number): number | undefined {
  if (!schedule) return;
  // 连续及按日期的安排覆盖整个区间，可复用 activityBounds 已解析的结束时刻。
  if (schedule.schedule_type === 'continuous') return boundsEnd ?? Date.parse(schedule.ends_at);
  if (schedule.schedule_type === 'date_range') return boundsEnd ?? serviceWindow(schedule)?.end;
  let tail: { from: number; to: number } | undefined;
  if (schedule.schedule_type === 'weekly') {
    // 任一周规则在末尾连续被排除 N 次，向前 N+1 周就能找到最后一场。补场始终完整参与计算。
    const to = startOfDay(schedule.duration_end_date) + dayMs;
    const weeks = (schedule.excluded_dates?.length ?? 0) + 1;
    tail = { from: to - weeks * 7 * dayMs, to };
  }
  let last: number | undefined;
  for (const { slot } of occurrences(schedule, tail)) {
    const end = Date.parse(slot.ends_at);
    if (last === undefined || end > last) last = end;
  }
  return last;
}
