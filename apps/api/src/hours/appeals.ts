import type { Appeal, AppealDecision, AppealInput, HourRekeyItem } from '@hongyan/contracts/types';
import { publicActivityStatuses } from '../activities/filters.js';
import { parseCalendarDate } from '../activities/schedule.js';
import { checkVersion, wrongState, BusinessError, invalid, invisible } from '../http.js';
import { type Tx } from '../database.js';
import { studentId, type Actor } from '../auth/session.guard.js';
import { audit } from '../audit.js';
import type { HourAppeal, Prisma } from '../generated/prisma/client.js';
import { enqueueHourNotices, organizerFeedbackTypes } from './events.js';
import { bindEvidence, evidenceFileView, withEvidenceFiles } from './evidence.js';
import { approvedOrigin, approvedTitles } from './read-ledger.js';
import type { SourceInfo } from './batch-data.js';
import { dateText } from './ledger-data.js';
import { beijingDay } from './values.js';

export const openAppealStates = ['pending', 'in_review'];
export const appealInclude = {
  ...withEvidenceFiles,
  student: { select: { student_no: true, account: { select: { display_name: true } } } },
  activity: { select: { activity_code: true, published_revision: true } },
} satisfies Prisma.HourAppealInclude;
type IncludedAppeal = Prisma.HourAppealGetPayload<{ include: typeof appealInclude }>;

export async function appealViews(tx: Tx, rows: IncludedAppeal[], own: boolean): Promise<Appeal[]> {
  const title = await approvedTitles(tx, rows.map((row) => ({
    activity_id: row.activity_id, revision: row.activity.published_revision,
  })));
  return rows.map((row) => ({
    id: row.id, version: row.version, student_id: row.student_id, activity_id: row.activity_id,
    evidence_file_ids: row.evidence_files.map(file => file.id), evidence_files: row.evidence_files.map(evidenceFileView),
    target_type: row.target_type as Appeal['target_type'], status: row.status as Appeal['status'],
    description: row.description, service_date: dateText(row.service_date),
    activity_title: title(row.activity_id, row.activity.published_revision) ?? row.activity.activity_code,
    ...(!own && { student_no: row.student.student_no, student_name: row.student.account.display_name }),
    ...(row.target_id && { target_id: row.target_id }), ...(row.resolution && { resolution: row.resolution }),
    ...(row.correction_batch_id && { correction_batch_id: row.correction_batch_id }),
    ...(row.correction_group_id && { correction_group_id: row.correction_group_id }),
    ...(row.requested_hours && { requested_hours: row.requested_hours.toFixed(1) }),
    result_hour_record_ids: row.result_hour_record_ids,
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(),
  }));
}

export async function appealActivity(tx: Tx, input: AppealInput, actor: Actor) {
  const student_id = studentId(actor);
  if (input.target_type === 'missing_hours') return [input.activity_id!];
  if (input.target_type === 'hours') {
    const row = await tx.hourRecord.findFirst({ where: { id: input.target_id, student_id, ...approvedOrigin }, select: { activity_id: true } });
    if (row) return [row.activity_id];
  }
  if (input.target_type === 'incident') {
    const row = await tx.incident.findFirst({
      where: { id: input.target_id, student_id }, select: { activity_id: true },
    });
    if (row) return [row.activity_id];
  }
  return invisible();
}

export function appealActivityScope(student_id: string): Prisma.ActivityWhereInput {
  return {
    deleted_at: null, published_revision: { not: null },
    OR: [
      { status: { in: publicActivityStatuses } },
      { status: 'archived', OR: [
        { registrations: { some: { student_id, status: 'accepted' } } },
        { attendance: { some: { student_id, status: { in: ['late', 'unregistered_participation'] }, cleared_at: null } } },
        { hour_records: { some: { student_id, status: 'current', ...approvedOrigin } } },
      ] },
    ],
  };
}

export async function createAppeal(tx: Tx, input: AppealInput, actor: Actor, now: Date) {
  const student_id = studentId(actor);
  const description = input.description.trim();
  if (!description) invalid('description', '请说明需要核实的情况');
  const missing = input.target_type === 'missing_hours';
  let resource: { activity_id: string; service_date: Date };
  if (missing) {
    const day = parseCalendarDate(input.service_date);
    if (!day || input.service_date! > beijingDay(now)) invalid('service_date', '请选择有效且非未来的服务日期');
    const published = await tx.activity.findFirst({
      where: { id: input.activity_id, ...appealActivityScope(student_id) },
      select: { id: true },
    }) ?? invisible();
    resource = { activity_id: published.id, service_date: day };
  } else {
    const where = { id: input.target_id, student_id };
    const select = { activity_id: true, service_date: true };
    resource = (input.target_type === 'hours' ? await tx.hourRecord.findFirst({ where: { ...where, ...approvedOrigin }, select })
      : await tx.incident.findFirst({ where: { ...where, status: 'confirmed' }, select })) ?? invisible();
  }
  if (await tx.hourAppeal.findFirst({ where: {
    student_id, target_type: input.target_type, status: { in: openAppealStates },
    ...(missing ? resource : { target_id: input.target_id }),
  }, select: { id: true } })) throw new BusinessError(409, 'conflict', '已有同一事项的未结案反馈');
  const row = await tx.hourAppeal.create({ data: {
    ...resource, student_id, target_type: input.target_type, target_id: input.target_id,
    description, requested_hours: input.requested_hours,
  }, include: appealInclude });
  const evidence_files = await bindEvidence(tx, input.evidence_file_ids, {
    purpose: 'appeal_evidence', accountId: actor.account_id, activityId: row.activity_id,
    businessId: row.id, targetId: input.target_id,
  });
  await audit(tx, { actor_id: actor.account_id, action: 'submit', resource_type: 'hour_appeal', resource_id: row.id,
    after: { status: row.status, target_type: row.target_type, activity_id: row.activity_id, service_date: dateText(row.service_date),
      evidence_file_ids: evidence_files.map(file => file.id) } });
  const recipients = organizerFeedbackTypes.includes(row.target_type) ? await tx.student.findMany({
    where: { id: { not: student_id }, account: { active: true,
      members: { some: { activity_id: row.activity_id } },
      roles: { some: { role: 'organizer', OR: [{ expires_at: null }, { expires_at: { gt: now } }] } },
    } }, select: { id: true },
  }) : [];
  await enqueueHourNotices(tx, 'hours_feedback', row.id, actor.account_id, recipients.map(({ id }) => ({
    student_id: id, activity_id: row.activity_id, title: '有新的活动反馈',
    body: '该活动收到新的本人记录反馈，请进入活动工作区核实',
  })));
  return (await appealViews(tx, [{ ...row, evidence_files }], true))[0];
}

type ResolutionAction = AppealDecision['resolution_action'];
type Source = { id: string; reviewed_at: Date | null; metadata?: unknown };
function resolution(source: Source, ids: string[], text: string) {
  const info = source.metadata as Partial<SourceInfo> | undefined;
  const label = info ? [info.source_file_name ?? '单条撤销', info.batch_code ?? source.id].join(' · ')
    : '修复组 ' + source.id.slice(0, 8);
  return { id: source.id, label, reviewed_at: source.reviewed_at?.toISOString(), ids, text };
}

const batchFields = { id: true, reviewed_at: true, metadata: true } as const;
const groupFields = { id: true, reviewed_at: true } as const;

// Start from the affected ledger key or original record. Unrelated approved jobs never enter the page.
export async function resolutionSources(tx: Tx, appeal: HourAppeal, action: ResolutionAction, origin: 'batch' | 'group') {
  const student_id = appeal.student_id;
  const missing = appeal.target_type === 'missing_hours' && action === 'add_missing_hours';
  if (!missing && (appeal.target_type !== 'hours' || !appeal.target_id)) return [];
  const original = !missing && await tx.hourRecord.findFirst({
    where: { id: appeal.target_id!, student_id }, select: { id: true, status: true, voided_by_batch_id: true, voided_by_group_id: true },
  });
  if (!missing && !original) return [];
  if (missing || (original && action === 'correct_hours' && origin === 'batch')) {
    const where = missing ? { activity_id: appeal.activity_id, service_date: appeal.service_date }
      : { supersedes_record_id: appeal.target_id! };
    const records = await tx.hourRecord.findMany({
      where: { ...where, student_id, status: 'current',
        ...(origin === 'batch' ? { source_batch: { status: 'approved' } } : { source_group: { status: 'approved' } }) },
      select: { id: true, hours: true, source_batch: { select: batchFields }, source_group: { select: groupFields } },
    });
    return records.map(r => resolution((origin === 'batch' ? r.source_batch : r.source_group)!, [r.id],
      missing ? '本人 ' + r.hours.toFixed(1) + ' 小时已补记' : '本人时长已更正为 ' + r.hours.toFixed(1) + ' 小时'));
  }
  if (!original || original.status !== 'voided') return [];
  if (action === 'void_hours' && origin === 'batch' && original.voided_by_batch_id) {
    const batch = await tx.hourImportBatch.findFirst({
      where: { id: original.voided_by_batch_id, status: 'approved' }, select: batchFields,
    });
    return batch ? [resolution(batch, [original.id], '本人错记时长已撤销')] : [];
  }
  if (action !== 'rekey_hours' || origin !== 'group' || !original.voided_by_group_id) return [];
  const group = await tx.hourCorrectionGroup.findFirst({
    where: { id: original.voided_by_group_id, status: 'approved' }, select: { ...groupFields, items: true },
  });
  if (!group) return [];
  const pair = (group.items as unknown as HourRekeyItem[]).find(item => item.source_record.id === original.id);
  if (!pair) return [];
  if (pair.target_student_id !== student_id) return [resolution(group, [original.id], '本人错记时长已撤销')];
  const target = pair.new_record_id && await tx.hourRecord.findFirst({
    where: { id: pair.new_record_id, student_id, status: 'current', correction_group_id: group.id }, select: { id: true },
  });
  return target ? [resolution(group, [original.id, target.id], '本人错记时长已撤销，正确的服务记录已补记')] : [];
}

async function resolutionFor(tx: Tx, appeal: HourAppeal, input: AppealDecision): Promise<{ ids: string[]; text: string }> {
  const { resolution_action: action, correction_batch_id: batchId, correction_group_id: groupId } = input;
  if (input.decision !== 'resolved') {
    if (action !== 'none' || batchId || groupId) invalid('resolution_action', '受理和驳回无需关联处理结果');
    return { ids: [], text: input.reason.trim() };
  }
  if (batchId && groupId) invalid('correction_group_id', '请选择一个已批准的处理结果');
  if (appeal.target_type === 'incident' && action === 'revoke_incident') {
    if (batchId || groupId) invalid('resolution_action', '异常结案仅关联异常撤销结果');
    if (!await tx.incident.findFirst({
      where: { id: appeal.target_id!, student_id: appeal.student_id, status: 'revoked' }, select: { id: true },
    })) invalid('resolution_action', '请先由老师正式撤销该异常');
    return { ids: [], text: '本人现场异常已撤销。' + input.reason.trim() };
  }
  if (!batchId && !groupId) invalid('resolution_action', '请选择已批准的处理结果');
  const sources = await resolutionSources(tx, appeal, action, batchId ? 'batch' : 'group');
  return sources.find(source => source.id === (batchId ?? groupId))
    ?? invalid('resolution_action', '所选结果尚未完成这条本人记录的处理，请复核');
}

export async function decideAppeal(tx: Tx, id: string, input: AppealDecision, actor: Actor) {
  const row = await tx.hourAppeal.findUnique({ where: { id } }) ?? invisible();
  checkVersion(row.version, input.expected_version);
  if (!openAppealStates.includes(row.status) || (input.decision === 'in_review' && row.status !== 'pending')) wrongState();
  const reason = input.reason.trim();
  if (!reason) invalid('reason', '请填写处理意见');
  const { ids, text } = await resolutionFor(tx, row, input);
  const supplied = input.result_hour_record_ids?.map((recordId) => recordId.toLowerCase());
  if (supplied && (supplied.length !== ids.length || new Set(supplied).size !== ids.length ||
    supplied.some((recordId) => !ids.includes(recordId)))) invalid('result_hour_record_ids', '结果须与本人账务一致');
  const updated = await tx.hourAppeal.update({ where: { id }, data: {
    status: input.decision, resolution: text, version: { increment: 1 },
    correction_batch_id: input.correction_batch_id, correction_group_id: input.correction_group_id, result_hour_record_ids: ids,
  }, include: appealInclude });
  await audit(tx, { actor_id: actor.account_id, action: input.decision, resource_type: 'hour_appeal', resource_id: id,
    reason, before: { status: row.status }, after: { status: updated.status, resolution_action: input.resolution_action,
      correction_batch_id: updated.correction_batch_id, correction_group_id: updated.correction_group_id, result_hour_record_ids: ids },
  });
  if (input.decision !== 'in_review') await enqueueHourNotices(tx, 'appeal_result', id, actor.account_id, [{
    student_id: row.student_id, activity_id: row.activity_id, title: '本人反馈已有处理结果',
    body: dateText(row.service_date) + ' · ' + text,
  }]);
  return (await appealViews(tx, [updated], false))[0];
}
