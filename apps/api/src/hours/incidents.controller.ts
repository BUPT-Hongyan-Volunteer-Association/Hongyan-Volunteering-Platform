import { incidentLabels, incidentParticipants } from './incident-data.js';
import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { ActivityInput, Incident as View, IncidentDecision, IncidentEdit, IncidentInput, VersionAction, ReasonAction, StudentEvidencePublication } from '@hongyan/contracts/types';
import { managedScope, publishedRevision, type LoadedActivity } from '../activities/read.js';
import { serviceDayMilliseconds } from '../activities/schedule.js';
import { validate } from '../validation.js';
import { BusinessError, checkVersion, wrongState, denied, envelope, invalid, isUuid, invisible, pagination } from '../http.js';
import { Workflow } from '../workflow.js';
import { studentId, type SessionRequest } from '../auth/session.guard.js';
import { audit, auditMany } from '../audit.js';
import { Database, readSnapshot } from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { bindEvidence, evidenceFileView, withEvidenceFiles } from './evidence.js';
import { enqueueHourNotices } from './events.js';
import { dateText, lockLedger } from './ledger-data.js';
import { beijingDay, normalizeFact } from './values.js';
import { staff } from '../auth/account-access.js';
import { parseCalendarDate } from '@hongyan/contracts/activity';

type Audience = 'own' | 'staff' | 'organizer';
type IncidentWithEvidence = Prisma.IncidentGetPayload<{ include: typeof withEvidenceFiles }>;

function incidentFields(input: IncidentEdit | IncidentInput, now: Date) {
  const day = parseCalendarDate(input.service_date);
  if (!day || input.service_date > beijingDay(now)) invalid('service_date', '请选择有效且非未来的日期');
  const facts = normalizeFact(input.facts);
  if (!facts) invalid('facts', '请填写情况说明');
  return { service_date: day, occurred_at: null, facts, kind: input.kind };
}

function checkServiceDate(activity: LoadedActivity, fields: ReturnType<typeof incidentFields>) {
  const revision = publishedRevision(activity) ?? invisible();
  const schedule = (revision.content as unknown as ActivityInput).schedule;
  if (fields.kind !== 'other' && !serviceDayMilliseconds(schedule, dateText(fields.service_date)))
    invalid('service_date', '请选择活动获批安排内的服务日期');
}

function incidentView(row: IncidentWithEvidence, audience: Audience = 'staff', actorId?: string): View {
  const own = audience === 'own';
  const unresolved = row.status === 'pending' || row.status === 'withdrawn';
  const summaryOnly = own ? unresolved
    : audience === 'organizer' && unresolved && row.submitted_by !== actorId;
  const { id, activity_id, student_id, status, version, facts, service_date, submitted_by,
    source_type, source_batch_id, source_row_number, reviewed_by, review_reason, revoked_at, created_at, updated_at } = row;
  const common = {
    id, version, activity_id, student_id, status: status as View['status'], service_date: dateText(service_date),
    ...(row.kind && { kind: row.kind as View['kind'] }), source_type: source_type as View['source_type'],
    discipline_status: 'not_enabled' as const, created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(audience === 'organizer' && { can_edit: status === 'pending' && submitted_by === actorId }),
    ...(audience === 'staff' && actorId && { can_review: status === 'pending' && submitted_by !== actorId }),
  };
  if (summaryOnly) return { ...common, facts: '', evidence_file_ids: [], evidence_files: [] };
  const visible = new Set(row.student_visible_file_ids);
  const copies = row.evidence_files.filter(file => file.purpose === 'redacted_evidence' && visible.has(file.id));
  const evidence = own ? copies : row.evidence_files.filter(file => file.purpose === 'incident_evidence');
  const studentFacts: Record<string,string> = { confirmed: '该日现场异常已核实，可在本人记录与反馈中提交说明',
    revoked: '该日现场异常记录已撤销', rejected: '审核结论为未认定违规' };
  return {
    ...common, facts: own ? row.student_summary ?? studentFacts[status] : facts,
    ...(!own && { submitted_by }), ...(!own && row.student_summary && { student_summary: row.student_summary }),
    evidence_file_ids: evidence.map(file => file.id), evidence_files: evidence.map(evidenceFileView),
    ...(audience !== 'organizer' && {
      student_visible_file_ids: copies.map(file => file.id), student_visible_files: copies.map(evidenceFileView),
      student_evidence_note: row.student_evidence_note ?? (own ? '审核员尚未发布本人可见材料' : undefined),
    }),
    ...(source_batch_id && { source_batch_id, source_row_number: source_row_number! }),
    ...(!own && reviewed_by && { reviewed_by }), ...(!own && review_reason && { review_reason }),
    ...(revoked_at && { revoked_at: revoked_at.toISOString() }),
  };
}

const statuses = ['pending', 'confirmed', 'rejected', 'revoked', 'withdrawn'];

@Controller()
export class HourIncidentsController {
  constructor(private db: Database, private workflow: Workflow) {}

  @Post('organizer/activities/:id/incidents')
  report(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const input = validate<IncidentInput>('incident_input', req.body);
    const fields = incidentFields(input, req.receivedAt);
    return this.workflow.run(req, { publishedActivityId: id }, 'workspace', async (tx, activity, actor) => {
      checkServiceDate(activity!, fields);
      const unregistered = input.kind === 'unregistered_participation';
      const people = input.people;
      if (people.some(p => unregistered ? !p.student_no : !p.student_id))
        invalid('people', '请核对人员选择方式');
      const students = await tx.student.findMany({
        where: unregistered ? { registrations: { none: { activity_id: id } },
          OR: people.map(p => ({ student_no: p.student_no!, account: { display_name: p.student_name!.trim() } })) }
          : { id: { in: people.map(p => p.student_id!) }, ...incidentParticipants(id) },
        select: { id: true, student_no: true },
      });
      if (students.length !== people.length) {
        if (unregistered) invalid('people', '请核对学号、姓名及未报名身份，人员不能重复');
        invisible();
      }
      const identities = new Map(students.map(p => [unregistered ? p.student_no : p.id, p.id]));
      const entries = people.map(person => ({
        student_id: identities.get(person.student_id?.toLowerCase() ?? person.student_no!)!,
        evidence: person.evidence_file_ids,
      }));
      const created = await tx.incident.createManyAndReturn({ data: entries.map(({student_id}) => ({
        ...fields, student_id, activity_id: id, status: 'pending', source_type: 'manual', submitted_by: actor.account_id,
      })) });
      const byStudent = new Map(created.map(row => [row.student_id, row]));
      const records = [];
      for (const entry of entries) {
        const row = byStudent.get(entry.student_id)!;
        const evidence_files = await bindEvidence(tx, entry.evidence, {
          purpose: 'incident_evidence', accountId: actor.account_id, activityId: id, businessId: row.id,
        });
        records.push(incidentView({ ...row, evidence_files }, 'organizer', actor.account_id));
      }
      await auditMany(tx, records.map(row => ({
        actor_id: actor.account_id, action: 'submit', resource_type: 'incident', resource_id: row.id,
        after: { status: row.status, kind: row.kind, service_date: row.service_date, evidence_file_ids: row.evidence_file_ids },
      })));
      return records;
    }, 'managed');
  }

  @Put('organizer/activities/:id/incidents/:incidentId')
  edit(@Param('id', ParseUUIDPipe) activityId: string, @Param('incidentId', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const input = validate<IncidentEdit>('incident_edit', req.body);
    return this.updatePending(activityId, id, req, input.expected_version, incidentFields(input, req.receivedAt));
  }

  @Delete('organizer/activities/:id/incidents/:incidentId')
  withdraw(@Param('id', ParseUUIDPipe) activityId: string, @Param('incidentId', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const input = validate<VersionAction>('version_action', req.body);
    return this.updatePending(activityId, id, req, input.expected_version);
  }

  private updatePending(activity_id: string, id: string, req: SessionRequest, version: number,
    fields?: ReturnType<typeof incidentFields>) {
    return this.workflow.run(req, { publishedActivityId: activity_id }, 'workspace', async (tx, activity, actor) => {
      const previous = await tx.incident.findFirst({ where: { id, activity_id, submitted_by: actor.account_id } }) ?? invisible();
      checkVersion(previous.version, version);
      if (previous.status !== 'pending') wrongState();
      if (fields && (dateText(previous.service_date) !== dateText(fields.service_date) || previous.kind !== fields.kind))
        checkServiceDate(activity!, fields);
      if (fields && (previous.kind === 'unregistered_participation') !== (fields.kind === 'unregistered_participation'))
        invalid('kind', '变更未报名身份请撤回后重新登记');
      const row = await tx.incident.update({ where: { id }, include: withEvidenceFiles,
        data: { ...(fields ?? { status: 'withdrawn' }), version: { increment: 1 } } });
      await audit(tx, { actor_id: actor.account_id, resource_type: 'incident', resource_id: id,
        action: fields ? 'edit' : 'withdraw', before: { version, status: previous.status, facts: previous.facts,
          kind: previous.kind, service_date: dateText(previous.service_date), occurred_at: previous.occurred_at?.toISOString() },
        after: { version: row.version, status: row.status, facts: row.facts, kind: row.kind,
          service_date: dateText(row.service_date), occurred_at: row.occurred_at?.toISOString() } });
      return incidentView(row, 'organizer', actor.account_id);
    }, 'managed');
  }

  @Get('organizer/activities/:id/incidents')
  activity(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: Record<string, string>) {
    const scope = query.scope ?? (req.actor.roles.includes('organizer') ? 'managed' : 'all');
    const day = query.service_date === undefined ? undefined : parseCalendarDate(query.service_date) ?? invalid('service_date', '服务日期无效');
    return this.page(query, { activity_id: id, service_date: day }, scope === 'managed' ? 'organizer' : 'staff',
      { id, ...managedScope(req.actor, scope) }, req.actor.account_id);
  }

  @Get('admin/incidents')
  queue(@Req() req: SessionRequest, @Query() query: Record<string, string>) {
    if (!staff(req.actor)) denied();
    const { status, student_id, activity_id, service_date, incident_id } = query;
    if (status !== undefined && !statuses.includes(status)) invalid('status', '异常状态无效');
    for (const [field, id] of Object.entries({ student_id, activity_id, incident_id })) {
      if (id !== undefined && !isUuid(id)) invalid(field, '标识无效');
    }
    const day = service_date === undefined ? undefined : parseCalendarDate(service_date) ?? invalid('service_date', '服务日期无效');
    return this.page(query, { id: incident_id, status, student_id, activity_id, service_date: day }, 'staff', undefined, req.actor.account_id);
  }

  @Get('me/incidents')
  mine(@Req() req: SessionRequest, @Query() query: Record<string, string>) {
    const id = studentId(req.actor);
    for (const field of ['incident_id', 'source_batch_id', 'activity_id'])
      if (query[field] !== undefined && !isUuid(query[field])) invalid(field, '标识无效');
    if (query.view && !['activity', 'violations'].includes(query.view)) invalid('view', '记录范围无效');
    return this.page(query, { activity_id: query.activity_id, student_id: id, id: query.incident_id, source_batch_id: query.source_batch_id,
      status: query.view === 'activity' ? undefined : 'confirmed' }, 'own');
  }

  @Get('me/eligibility')
  eligibility(@Req() req: SessionRequest) {
    studentId(req.actor);
    return envelope({ mode: 'off', decision: 'not_enforced' });
  }

  @Get('admin/restrictions')
  restrictions(@Req() req: SessionRequest, @Query() query: Record<string, string>) {
    if (!staff(req.actor)) denied();
    const { page, page_size } = pagination(query);
    return envelope({ mode: 'off', items: [], total: 0, page, page_size });
  }

  @Post('admin/restrictions')
  reserveRestriction(@Req() req: SessionRequest) {
    if (!staff(req.actor)) denied();
    return this.workflow.run(req, null, 'review', () => {
      throw new BusinessError(409, 'rules_disabled', '资格限制规则尚未启用');
    });
  }

  private page(query: Record<string, string>, where: Prisma.IncidentWhereInput, audience: Audience = 'staff', scope?: Prisma.ActivityWhereInput, actorId?: string) {
    const page = pagination(query);
    return this.db.$transaction(async (tx) => {
      if (scope && !await tx.activity.findFirst({ where: scope, select: { id: true } })) invisible();
      const items = await tx.incident.findMany({ where, include: withEvidenceFiles, skip: page.skip, take: page.page_size,
        orderBy: [{ created_at: 'desc' }, { id: 'asc' }] });
      const labels = await incidentLabels(tx, items, audience === 'own');
      return envelope({ items: items.map(row => ({ ...incidentView(row, audience, actorId), ...labels(row) })), page: page.page,
        page_size: page.page_size, total: await tx.incident.count({ where }) });
    }, readSnapshot);
  }

  @Put('admin/incidents/:id/student-evidence')
  async publish(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    if (!staff(req.actor)) denied();
    const input = validate<StudentEvidencePublication>('student_evidence_publication', req.body);
    const reason = input.reason.trim();
    if (!reason) invalid('reason', '请填写向本人展示的材料说明');
    const ids = input.student_visible_file_ids.map(fileId => fileId.toLowerCase());
    const reference = await this.db.incident.findUnique({ where: { id }, select: { activity_id: true } }) ?? invisible();
    return this.workflow.runScopedActivity(req, reference.activity_id, 'review', async (tx, actor) => {
      const previous = await tx.incident.findUniqueOrThrow({ where: { id } });
      checkVersion(previous.version, input.expected_version);
      if (ids.length) {
        const count = await tx.evidenceFile.count({ where: {
          id: { in: ids }, purpose: 'redacted_evidence', incident_id: id, target_id: id, activity_id: previous.activity_id,
          source: { is: { purpose: 'incident_evidence', incident_id: id, activity_id: previous.activity_id } },
          OR: [{ uploaded_by: actor.account_id }, { id: { in: previous.student_visible_file_ids } }],
        } });
        if (count !== ids.length) invalid('student_visible_file_ids', '副本须为本异常已发布或由本人上传的同源处理后材料');
      }
      const updated = await tx.incident.update({ where: { id }, data: {
        student_visible_file_ids: ids, student_evidence_note: reason, version: { increment: 1 },
      }, include: withEvidenceFiles });
      await audit(tx, { actor_id: actor.account_id, action: 'publish_student_evidence', resource_type: 'incident',
        resource_id: id, reason,
        before: { version: previous.version, student_visible_file_ids: previous.student_visible_file_ids, student_evidence_note: previous.student_evidence_note },
        after: { version: updated.version, student_visible_file_ids: ids, student_evidence_note: reason },
      });
      return incidentView(updated);
    });
  }

  @Post('admin/incidents/:id/decision') @HttpCode(200)
  decide(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const input = validate<IncidentDecision>('incident_decision', req.body);
    return this.change(req, id, input, input.decision, input.student_summary?.trim());
  }

  @Post('admin/incidents/:id/revoke') @HttpCode(200)
  revoke(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    return this.change(req, id, validate<ReasonAction>('reason_action', req.body), 'revoked');
  }

  private async change(req: SessionRequest, id: string, input: ReasonAction, status: 'confirmed' | 'rejected' | 'revoked', studentSummary?: string) {
    if (!staff(req.actor)) denied();
    const reason = input.reason.trim();
    if (!reason) invalid('reason', '请填写核实或撤销原因');
    const reference = await this.db.incident.findUnique({ where: { id }, select: { activity_id: true } }) ?? invisible();
    return this.workflow.runScopedActivity(req, reference.activity_id, 'review', async (tx, actor, reauthorize) => {
      const row = await tx.incident.findUniqueOrThrow({ where: { id } });
      const service_date = dateText(row.service_date);
      await lockLedger(tx, [{ ...row, service_date }]);
      await reauthorize();
      checkVersion(row.version, input.expected_version);
      if (row.status !== (status === 'revoked' ? 'confirmed' : 'pending')) wrongState();
      if (status !== 'revoked' && row.submitted_by === actor.account_id) denied();
      const updated = await tx.incident.update({ where: { id }, data: {
        status, version: { increment: 1 }, ...(status === 'revoked' ? { revoked_at: req.receivedAt } :
          { reviewed_by: actor.account_id, review_reason: reason, student_summary: studentSummary || null }),
      }, include: withEvidenceFiles });
      await audit(tx, { actor_id: actor.account_id, action: status, resource_type: 'incident', resource_id: id, reason,
        before: { status: row.status, version: row.version }, after: { status, version: updated.version } });
      if (status !== 'rejected') await enqueueHourNotices(tx, 'hours_result', id, actor.account_id, [{
        student_id: row.student_id, activity_id: row.activity_id, title: '现场异常核实结果',
        body: service_date + (status === 'revoked' ? ' 的现场异常记录已撤销' : ' 的现场异常已核实，详情见本人记录'),
      }], updated.version);
      return incidentView(updated);
    });
  }
}
