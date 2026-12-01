import { incidentLabels, incidentParticipants } from './incident-data.js';
import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { Incident as View, IncidentDecision, IncidentInput, ReasonAction, StudentEvidencePublication } from '@hongyan/contracts/types';
import { managedScope, pagination, staff } from '../activities/read.js';
import { parseCalendarDate } from '../activities/schedule.js';
import { validate } from '../validation.js';
import { BusinessError, checkVersion, wrongState, denied, envelope, invalid, isUuid, invisible } from '../http.js';
import { Workflow } from '../workflow.js';
import { studentId, type SessionRequest } from '../auth/session.guard.js';
import { audit } from '../audit.js';
import { Database } from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { bindEvidence, evidenceFileView, withEvidenceFiles } from './evidence.js';
import { enqueueHourNotices } from './events.js';
import { dateText, lockLedger } from './ledger-data.js';
import { beijingDay, normalizeFact } from './values.js';

type Audience = 'own' | 'staff' | 'organizer';
type IncidentWithEvidence = Prisma.IncidentGetPayload<{ include: typeof withEvidenceFiles }>;

function incidentView(row: IncidentWithEvidence, audience: Audience = 'staff'): View {
  const own = audience === 'own';
  const visibleIds = new Set(row.student_visible_file_ids);
  const copies = row.evidence_files.filter(file => file.purpose === 'redacted_evidence' && visibleIds.has(file.id));
  const evidence = own ? copies : row.evidence_files.filter(file => file.purpose === 'incident_evidence');
  const { id, activity_id, student_id, status, version, facts, service_date, occurred_at, submitted_by,
    source_type, source_batch_id, source_row_number, reviewed_by, review_reason, revoked_at, created_at, updated_at } = row;
  const studentFacts = row.student_summary ?? (status === 'revoked'
    ? '该日现场异常记录已撤销'
    : '该日现场异常已核实，可在本人记录与反馈中提交说明');
  return {
    id, version, activity_id, student_id, submitted_by, status: status as View['status'],
    facts: own ? studentFacts : facts,
    ...(!own && row.student_summary && { student_summary: row.student_summary }),
    evidence_file_ids: evidence.map(file => file.id), evidence_files: evidence.map(evidenceFileView),
    ...(audience !== 'organizer' && {
      student_visible_file_ids: copies.map(file => file.id), student_visible_files: copies.map(evidenceFileView),
      student_evidence_note: row.student_evidence_note ?? (own ? '审核员尚未发布本人可见材料' : undefined),
    }),
    service_date: dateText(service_date), source_type: source_type as View['source_type'],
    discipline_status: 'not_enabled', created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(occurred_at && { occurred_at: occurred_at.toISOString() }),
    ...(source_batch_id && { source_batch_id, source_row_number: source_row_number! }),
    ...(reviewed_by && { reviewed_by }), ...(!own && review_reason && { review_reason }),
    ...(revoked_at && { revoked_at: revoked_at.toISOString() }),
  };
}

const statuses = ['pending', 'confirmed', 'rejected', 'revoked'];

@Controller()
export class HourIncidentsController {
  constructor(private db: Database, private workflow: Workflow) {}

  @Post('organizer/activities/:id/incidents')
  report(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const input = validate<IncidentInput>('incident_input', req.body);
    const facts = normalizeFact(input.facts);
    if (!facts) invalid('facts', '请填写现场事实');
    const occurred_at = new Date(input.occurred_at);
    if (occurred_at > req.receivedAt) invalid('occurred_at', '发生时间不能在未来');
    const service_date = parseCalendarDate(beijingDay(occurred_at))!;
    return this.workflow.runScopedActivity(req, id, 'workspace', async (tx, actor) => {
      const person = await tx.student.findFirst({
        where: { id: input.student_id, ...incidentParticipants(id) }, select: { id: true },
      });
      if (!person) invisible();
      const saved = await tx.incident.create({ data: { activity_id: id, student_id: input.student_id,
        service_date, occurred_at, facts, status: 'pending', source_type: 'manual', submitted_by: actor.account_id },
      });
      const evidence_files = await bindEvidence(tx, input.evidence_file_ids, {
        purpose: 'incident_evidence', accountId: actor.account_id, activityId: id, businessId: saved.id,
      });
      await audit(tx, { actor_id: actor.account_id, action: 'submit', resource_type: 'incident',
        resource_id: saved.id, after: { status: saved.status, service_date: dateText(service_date),
          evidence_file_ids: evidence_files.map(file => file.id) } });
      return incidentView({ ...saved, evidence_files }, 'organizer');
    }, 'managed');
  }

  @Get('organizer/activities/:id/incidents')
  activity(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: Record<string, string>) {
    const scope = query.scope ?? (req.actor.roles.includes('organizer') ? 'managed' : 'all');
    return this.page(query, { activity_id: id, ...(scope === 'managed' && { OR: [
      { status: { not: 'pending' } }, { submitted_by: req.actor.account_id },
    ] }) }, scope === 'managed' ? 'organizer' : 'staff', { id, ...managedScope(req.actor, scope) });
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
    return this.page(query, { id: incident_id, status, student_id, activity_id, service_date: day });
  }

  @Get('me/incidents')
  mine(@Req() req: SessionRequest, @Query() query: Record<string, string>) {
    const id = studentId(req.actor);
    for (const field of ['incident_id', 'source_batch_id'])
      if (query[field] !== undefined && !uuid.test(query[field])) invalid(field, '标识无效');
    return this.page(query, { student_id: id, id: query.incident_id, source_batch_id: query.source_batch_id,
      status: { in: ['confirmed', 'revoked'] } }, 'own');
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

  private page(query: Record<string, string>, where: Prisma.IncidentWhereInput, audience: Audience = 'staff', scope?: Prisma.ActivityWhereInput) {
    const page = pagination(query);
    return this.db.$transaction(async (tx) => {
      if (scope && !await tx.activity.findFirst({ where: scope, select: { id: true } })) invisible();
      const items = await tx.incident.findMany({ where, include: withEvidenceFiles, skip: page.skip, take: page.page_size,
        orderBy: [{ created_at: 'desc' }, { id: 'asc' }] });
      const labels = await incidentLabels(tx, items, audience === 'own');
      return envelope({ items: items.map(row => ({ ...incidentView(row, audience), ...labels(row) })), page: page.page,
        page_size: page.page_size, total: await tx.incident.count({ where }) });
    }, { isolationLevel: 'RepeatableRead' });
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
    if (input.decision === 'rejected' && input.student_summary?.trim()) invalid('student_summary', '仅确认后可发布本人说明');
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
