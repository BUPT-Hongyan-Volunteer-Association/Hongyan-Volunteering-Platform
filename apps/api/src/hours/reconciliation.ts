import { dateWindow, parseCalendarDate } from '@hongyan/contracts/calendar';
import { serviceSlotText } from '@hongyan/contracts/activity';
import type { ActivitySchedule, HourReconciliation, HourRow, RegistrationItem } from '@hongyan/contracts/types';
import { managedScope } from '../activities/read.js';
import { servicePeriods } from '../activities/schedule.js';
import { validRoleAt } from '../auth/account-access.js';
import type { SessionRequest } from '../auth/session.guard.js';
import type { Tx } from '../database.js';
import { invalid, invisible, wrongState, pagination } from '../http.js';
import { wholeItemId } from '../registrations/enrollment.js';
import type { SourceInfo } from './batch-data.js';
import { approvedOrigin } from './read-ledger.js';
import { validScheduleRevision } from './values.js';

type Registration = {
  item_id: string; item_label: string | null; status: string; submitted_at: Date; version: number;
  history: { version: number; status: string; changed_at: Date | null; submitted_at: Date }[];
};
type Schedule = { revision: number; schedule: ActivitySchedule; registration_items: RegistrationItem[] | null };

function daySchedule({ revision, schedule, registration_items }: Schedule, day: string) {
  const { start, end } = dateWindow(day, 'day');
  const periods = [...servicePeriods(schedule, start, end)];
  const jobs = periods.length ? registration_items : null;
  const items = new Map(jobs?.map(({ id, role, starts_at, ends_at }) => {
    const slot = starts_at && ends_at && serviceSlotText(starts_at, ends_at, day);
    return [id, { label: [role, slot].filter(Boolean).join(' · '),
      from: starts_at ? Math.max(start, Date.parse(starts_at)) : start,
      to: ends_at ? Math.min(end, Date.parse(ends_at)) : end }];
  }));
  return { revision, periods, items, from: start, to: end, dateOnly: schedule.schedule_type === 'date_range' };
}

// 服务日、当次服务、本人岗位、录取至退出四段须同时有正交集。缺失决定时间时只判断可能性。
function assignment(r: Registration, plan?: ReturnType<typeof daySchedule>): { label: string; from: number; issue?: string } | undefined {
  const item = plan?.items.get(r.item_id);
  const label = item?.label ?? r.item_label ?? (r.item_id === wholeItemId ? '整批报名' : '未知报名项');
  const slot = { label, from: item?.from ?? plan?.from ?? Infinity };
  if (!plan) return { ...slot, issue: '无法确认获批版本' };
  if (!plan.periods.length) return;
  const { from, to } = item ?? plan;
  const overlaps = (start: number, end: number) => plan.periods.some(p =>
    Math.max(from, p.start, start) < Math.min(to, p.end, end));
  let uncertain = false;
  for (const [i, state] of r.history.entries()) {
    if (state.status !== 'accepted') continue;
    const next = r.history[i + 1];
    if (!overlaps((state.changed_at ?? state.submitted_at).getTime(), next?.changed_at?.getTime() ?? Infinity)) continue;
    if (!item && r.item_id !== wholeItemId) return { ...slot, issue: '获批版本中找不到该报名项' };
    const complete = next ? next.changed_at && next.version === state.version + 1
      : state.version === r.version && r.status === 'accepted';
    if (state.changed_at && complete) return slot;
    uncertain = true;
  }
  const last = r.history.at(-1);
  const ended = last?.status === 'exited' && last.version === r.version ? last.changed_at : null;
  if (uncertain || (r.history.length < r.version && overlaps(r.submitted_at.getTime(), ended?.getTime() ?? Infinity)))
    return { ...slot, issue: '录取或退出历史不完整' };
}

async function dayPlans(tx: Tx, activityId: string, day: string, batchRevision?: number) {
  const schedules = await tx.$queryRaw<Schedule[]>`
    SELECT revision, content->'schedule' AS schedule, content->'registration_items' AS registration_items
    FROM activity_revision WHERE activity_id = ${activityId}::uuid AND revision_state = 'approved'
      AND content->'schedule'->>'schedule_type' IS NOT NULL ORDER BY revision`;
  const plans = schedules.map(row => daySchedule(row, day));
  const byVersion = new Map(plans.map(plan => [plan.revision, plan]));
  const reference = batchRevision ? byVersion.get(batchRevision) : plans.length === 1 ? plans[0] : undefined;
  const active = plans.filter(plan => plan.periods.length);
  const alternatives = active.filter(plan => plan !== reference);
  const basis = !plans.length ? '未找到可核对的获批安排' : !active.length ? '该日无服务时段'
    : reference?.periods.length ? '无个人记录时按获批版本 ' + reference.revision + ' 核对'
    : '本批无法确定当日安排，其他版本的匹配仅供参考';

  function match(registrations: Registration[], revision?: number | null) {
    const plan = revision ? byVersion.get(revision) : reference;
    const inspect = (candidate?: typeof plan) => registrations.map(r => assignment(r, candidate)).filter(r => !!r);
    if (revision || !plans.length) return { matches: inspect(plan), plan };
    const matches = reference && inspect(reference);
    if (matches?.length) return { matches, plan: reference };

    // 不用其他人的行推断本人版本。只有其他获批安排能匹配时，保留依据，单列待人工确认。
    const candidates = alternatives.map(plan => ({ plan, matches: inspect(plan) })).filter(c => c.matches.length);
    const versions = candidates.map(c => c.plan.revision).join('、');
    return { matches: candidates.flatMap(c => c.matches), plan: undefined,
      note: '个人安排不明确，可能对应获批版本 ' + versions +
        (candidates.some(c => c.plan.dateOnly) ? '（含仅有日期的安排）' : '') };
  }
  return { basis, match };
}

type Entry = { student_id: string; revision: number | null; source: string };
type BatchRow = Entry & { own: boolean; action: HourRow['action']; existing_id: string | null; existing_version: number | null };
type LedgerRecord = { id: string; version: number; status: string };

// 撤销会保留原账 ID 并递增版本。只有撤销后重新生成的更正才能恢复该笔时长。
function inPreview(row?: BatchRow, record?: LedgerRecord) {
  if (!row || row.action === 'error' || row.action === 'void') return false;
  if (row.action === 'add') return !record;
  if (!record || record.id !== row.existing_id || record.version !== row.existing_version) return false;
  return row.action === 'correct' || record.status === 'current';
}

async function batchEntries(tx: Tx, activityId: string, batchId: string, day: string, ledger: ReadonlyMap<string, LedgerRecord>) {
  // 只读原表匹配键。其他待审批次仅新增、更正可能产生时长，修复组只取本活动的目标键。
  const rows = await tx.$queryRaw<BatchRow[]>`
    SELECT detail->>'student_id' AS student_id, detail->'bound_schedule_revision' AS revision,
      b.id = ${batchId}::uuid AS own, r.action, detail->>'existing_record_id' AS existing_id,
      detail->'existing_version' AS existing_version, '第 ' || r.row_number || ' 行' AS source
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
  const own = new Map<string, BatchRow>();
  const pending = new Map(targets.filter(row => !ledger.has(row.student_id)).map(row => [row.student_id, row]));
  for (const row of rows) {
    if (row.own) {
      if (!own.has(row.student_id)) own.set(row.student_id, row);
    } else if (inPreview(row, ledger.get(row.student_id))) {
      pending.set(row.student_id, { ...row, source: '其他批次' });
    }
  }
  return { own, pending };
}

export async function reconcileHours(tx: Tx, req: SessionRequest, activityId: string, batchId: string,
  query: Record<string, string>): Promise<HourReconciliation> {
  const { page, page_size, skip } = pagination(query);
  const day = query.service_date, date = parseCalendarDate(day) ?? invalid('service_date', '请选择有效的服务日期');
  const counts: HourReconciliation['counts'] = { needs_check: 0, listed: 0, credited: 0, pending: 0, uncertain: 0 };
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
    select: { id: true, status: true, metadata: true },
  }) ?? invisible();
  if (['validating', 'failed'].includes(batch.status)) wrongState();
  const records = await tx.hourRecord.findMany({
    where: { activity_id: activityId, service_date: date, status: { in: ['current', 'voided'] }, ...approvedOrigin },
    select: { id: true, version: true, student_id: true, origin_schedule_revision: true, status: true, batch_id: true, correction_group_id: true },
    orderBy: { version: 'desc' },
  });
  // 撤销后仍可核对原安排，但只有现行账目能证明已经入账。
  const ledger = new Map<string, typeof records[number]>();
  for (const record of records) {
    if (record.status === 'current' || !ledger.has(record.student_id)) ledger.set(record.student_id, record);
  }
  const { own, pending } = await batchEntries(tx, activityId, batchId, day, ledger);
  const { basis, match } = await dayPlans(tx, activityId, day, (batch.metadata as unknown as SourceInfo).schedule_revision);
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
  const preview = !['approved', 'rejected'].includes(batch.status);
  const items: HourReconciliation['items'] = [];
  for (const student of students) {
    const row = own.get(student.id), record = ledger.get(student.id), review = pending.get(student.id);
    const rowVersion = row?.action === 'error' ? undefined : row?.revision;
    const { matches, plan, note } = match(student.registrations,
      record?.origin_schedule_revision ?? rowVersion ?? review?.revision);
    if (!matches.length) continue;
    const current = record?.status === 'current';
    const postedHere = current && record.batch_id === batch.id;
    const listed = postedHere || (preview && inPreview(row, record));
    const group = !plan || matches.every(m => m.issue) ? 'uncertain' : listed ? 'listed' : current ? 'credited'
      : review ? 'pending' : 'needs_check';
    counts[group]++;
    if (group !== status || counts[group] <= skip || items.length >= page_size) continue;
    matches.sort((a, b) => a.from - b.from || a.label.localeCompare(b.label, 'zh-CN'));
    const notes = [note, plan?.dateOnly && '安排仅有日期，按北京时间自然日核对',
      row && '本批' + row.source + (row.action === 'error' ? '有误' : ''),
      row && !validScheduleRevision(row.revision) && '原表行缺少有效安排版本',
      current && (postedHere ? '本批已入账' : record.correction_group_id ? '修复组已入账' : '其他批次已入账'),
      record?.status === 'voided' && '原账已撤销', review && review.source + '审批中'];
    items.push({ student_id: student.id, student_no: student.student_no, student_name: student.account.display_name,
      schedule_revision: plan?.revision, note: notes.filter(Boolean).join(' · ') || undefined,
      assignments: [...new Set(matches.map(m => m.issue ? m.label + '（' + m.issue + '）' : m.label))] });
  }
  return { service_date: day, read_at: now.toISOString(), basis, status, counts, items, page, page_size, total: counts[status] };
}
