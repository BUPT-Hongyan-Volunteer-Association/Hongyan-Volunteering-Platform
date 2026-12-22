import { registrationItemLabel } from '@hongyan/contracts/activity';
import type { ActivitySchedule, HourReconciliation, RegistrationItem } from '@hongyan/contracts/types';
import { managedScope, pagination } from '../activities/read.js';
import { parseCalendarDate, servicePeriods } from '../activities/schedule.js';
import { validRoleAt } from '../auth/account-access.js';
import type { SessionRequest } from '../auth/session.guard.js';
import type { Tx } from '../database.js';
import { invalid, invisible, wrongState } from '../http.js';
import { wholeItemId } from '../registrations/enrollment.js';
import type { SourceInfo } from './batch-data.js';
import { approvedOrigin } from './read-ledger.js';
import { validScheduleRevision } from './values.js';

type Registration = {
  item_id: string; item_label: string | null; status: string; submitted_at: Date; version: number;
  history: { version: number; status: string; changed_at: Date | null; submitted_at: Date }[];
};
type Schedule = { schedule: ActivitySchedule; registration_items: RegistrationItem[] | null };

function daySchedule({ schedule, registration_items }: Schedule, day: string) {
  const from = Date.parse(day + 'T00:00:00+08:00'), to = from + 86400000;
  const periods = [...servicePeriods(schedule, from, to)];
  const items = new Map(registration_items?.map(item => [item.id, item]));
  return { periods, items, from, to, dateOnly: schedule.schedule_type === 'date_range' };
}

// 服务日、当次服务、本人岗位、录取至退出四段须同时有正交集。缺失决定时间时只判断可能性。
function assignment(r: Registration, plan?: ReturnType<typeof daySchedule>) {
  const item = plan?.items.get(r.item_id);
  const label = item ? registrationItemLabel(item) : r.item_label ?? (r.item_id === wholeItemId ? '整批报名' : '未知报名项');
  if (!plan) return { label, issue: '无法确认获批版本' };
  if (!plan.periods.length) return;
  const from = item?.starts_at ? Math.max(plan.from, Date.parse(item.starts_at)) : plan.from;
  const to = item?.ends_at ? Math.min(plan.to, Date.parse(item.ends_at)) : plan.to;
  const overlaps = (start: number, end: number) => plan.periods.some(p =>
    Math.max(from, p.start, start) < Math.min(to, p.end, end));
  let uncertain = false;
  for (const [i, state] of r.history.entries()) {
    if (state.status !== 'accepted') continue;
    const next = r.history[i + 1];
    if (!overlaps((state.changed_at ?? state.submitted_at).getTime(), next?.changed_at?.getTime() ?? Infinity)) continue;
    if (!item && r.item_id !== wholeItemId) return { label, issue: '获批版本中找不到该报名项' };
    const complete = next ? next.changed_at && next.version === state.version + 1
      : state.version === r.version && r.status === 'accepted';
    if (state.changed_at && complete) return { label };
    uncertain = true;
  }
  const last = r.history.at(-1);
  const ended = last?.status === 'exited' && last.version === r.version ? last.changed_at : null;
  if (uncertain || (r.history.length < r.version && overlaps(r.submitted_at.getTime(), ended?.getTime() ?? Infinity)))
    return { label, issue: '录取或退出历史不完整' };
}

type Entry = { student_id: string; revision: number | null; source: string };
async function batchEntries(tx: Tx, activityId: string, batchId: string, day: string) {
  // 只读原表匹配键。其他待审批次仅新增、更正可能产生时长，修复组只取本活动的目标键。
  const rows = await tx.$queryRaw<(Entry & { own: boolean; action: string })[]>`
    SELECT detail->>'student_id' AS student_id, detail->'bound_schedule_revision' AS revision,
      b.id = ${batchId}::uuid AS own, r.action, '第 ' || r.row_number || ' 行' AS source
    FROM hour_import_batch b JOIN hour_import_row r ON r.batch_id = b.id
    WHERE b.activity_id = ${activityId}::uuid AND detail->>'service_date' = ${day}
      AND (b.id = ${batchId}::uuid OR (b.status = 'pending_review' AND r.action IN ('add','correct')))
    ORDER BY b.created_at, b.id, r.action = 'error', r.row_number`;
  const targets = await tx.$queryRaw<Entry[]>`
    SELECT item->>'target_student_id' AS student_id, item->'target_schedule_revision' AS revision, '修复组' AS source
    FROM hour_correction_group_activity a JOIN hour_correction_group g ON g.id = a.group_id
    CROSS JOIN LATERAL jsonb_array_elements(g.items) item
    WHERE a.activity_id = ${activityId}::uuid AND g.status = 'pending_review'
      AND item->>'target_activity_id' = a.activity_id::text AND item->>'target_service_date' = ${day}
    ORDER BY g.created_at, g.id`;
  const own = new Map<string, typeof rows[number]>();
  const pending = new Map(targets.map(row => [row.student_id, row]));
  for (const row of rows) {
    if (!row.own) pending.set(row.student_id, { ...row, source: '其他批次' });
    else if (!own.has(row.student_id)) own.set(row.student_id, row);
  }
  return { own, pending };
}

export async function reconcileHours(tx: Tx, req: SessionRequest, activityId: string, batchId: string,
  query: Record<string, string>): Promise<HourReconciliation> {
  const { page, page_size, skip } = pagination(query);
  const day = query.service_date, date = parseCalendarDate(day) ?? invalid('service_date', '请选择有效的服务日期');
  const counts = { needs_check: 0, listed: 0, credited: 0, pending: 0, uncertain: 0 };
  const status = (query.status ?? 'needs_check') as HourReconciliation['status'];
  if (typeof status !== 'string' || !Object.hasOwn(counts, status)) invalid('status', '请选择核对状态');
  const now = new Date();
  const account = {
    id: req.actor.account_id, active: true, must_change_password: false,
    roles: { some: { role: 'organizer' as const, ...validRoleAt(now) } },
    sessions: { some: { id_hash: req.sessionHash, expires_at: { gt: now } } },
  };
  const batch = await tx.hourImportBatch.findFirst({
    where: { id: batchId, activity_id: activityId, activity: { ...managedScope(req.actor, 'managed'),
      AND: { members: { some: { account } } } } },
    select: { status: true, metadata: true, activity: { select: { published_revision: true } } },
  }) ?? invisible();
  if (['validating', 'failed'].includes(batch.status)) wrongState();
  const { own, pending } = await batchEntries(tx, activityId, batchId, day);
  const records = await tx.hourRecord.findMany({
    where: { activity_id: activityId, service_date: date, status: { in: ['current', 'voided'] }, ...approvedOrigin },
    select: { student_id: true, origin_schedule_revision: true, status: true, correction_group_id: true },
    orderBy: { version: 'desc' },
  });
  // 更正按原账版本核对。未出现的学生只能参考当日唯一绑定版本或当前获批版本。
  const ledger = new Map<string, typeof records[number]>();
  for (const record of records) {
    if (record.status === 'current' || !ledger.has(record.student_id)) ledger.set(record.student_id, record);
  }
  const bound = new Set([...own.values()].map(row => row.revision).filter(validScheduleRevision));
  const revision = (batch.metadata as unknown as SourceInfo).schedule_revision ??
    (bound.size === 1 ? [...bound][0] : undefined);
  const fallback = revision ?? batch.activity.published_revision ?? undefined;
  const revisions = [fallback, ...bound, ...records.map(r => r.origin_schedule_revision),
    ...[...pending.values()].map(r => r.revision)].filter(validScheduleRevision);
  const schedules = await tx.$queryRaw<(Schedule & { revision: number })[]>`
    SELECT revision, content->'schedule' AS schedule, content->'registration_items' AS registration_items
    FROM activity_revision WHERE activity_id = ${activityId}::uuid AND revision_state = 'approved'
      AND content->'schedule'->>'schedule_type' IS NOT NULL AND revision = ANY(${[...new Set(revisions)]}::int[])`;
  const plans = new Map(schedules.map(row => [row.revision, daySchedule(row, day)]));
  const reference = fallback && plans.get(fallback);
  const basis = reference ? (revision ? '无个人记录时按获批版本 ' : '版本不明时仅参考当前获批版本 ') +
    fallback + (reference.periods.length ? '' : '，该日无服务时段') : '无法确定本批适用的获批版本';
  const where = { activity_id: activityId, OR: [
    { status: { in: ['accepted', 'exited'] } }, { history: { some: { status: 'accepted' } } },
  ] };
  const students = await tx.student.findMany({
    where: { registrations: { some: where } }, orderBy: { student_no: 'asc' },
    select: { id: true, student_no: true, account: { select: { display_name: true } },
      registrations: { where, orderBy: { item_id: 'asc' }, select: {
        status: true, version: true, submitted_at: true, item_id: true, item_label: true,
        history: { orderBy: { version: 'asc' }, select: { status: true, version: true, submitted_at: true, changed_at: true } },
      } } },
  });
  const items: HourReconciliation['items'] = [];
  for (const student of students) {
    const row = own.get(student.id), record = ledger.get(student.id), review = pending.get(student.id);
    const version = row?.revision ?? record?.origin_schedule_revision ?? review?.revision ?? fallback;
    const plan = version ? plans.get(version) : undefined;
    const matches = student.registrations.map(r => assignment(r, plan)).filter(r => !!r);
    if (!matches.length) continue;
    const current = record?.status === 'current';
    const listed = row && row.action !== 'error' && row.action !== 'void' && batch.status !== 'rejected'
      && (current || (batch.status !== 'approved' && ['add', 'correct'].includes(row.action)));
    const group = matches.every(m => m.issue) ? 'uncertain' : listed ? 'listed' : current ? 'credited'
      : review ? 'pending' : 'needs_check';
    counts[group]++;
    if (group !== status || counts[group] <= skip || items.length >= page_size) continue;
    const notes = [plan?.dateOnly && '安排仅有日期，按北京时间自然日核对',
      row && '本批' + row.source + (row.action === 'error' ? '有误' : ''),
      row && !row.revision && '原表行缺少安排版本',
      current && (record.correction_group_id ? '修复组已入账' : '批次已入账'),
      record?.status === 'voided' && '原账已撤销', review && review.source + '审批中'];
    items.push({ student_id: student.id, student_no: student.student_no, student_name: student.account.display_name,
      schedule_revision: plan ? version : undefined, note: notes.filter(Boolean).join(' · ') || undefined,
      assignments: matches.map(m => m.issue ? m.label + '（' + m.issue + '）' : m.label) });
  }
  return { service_date: day, read_at: now.toISOString(), basis, status, counts, items, page, page_size, total: counts[status] };
}
