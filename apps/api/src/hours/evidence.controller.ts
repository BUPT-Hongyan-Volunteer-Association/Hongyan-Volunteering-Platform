import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import type { EvidencePurpose } from '@hongyan/contracts/types';
import { managedScope, staff } from '../activities/read.js';
import { audit } from '../audit.js';
import { studentId, type Actor, type SessionRequest } from '../auth/session.guard.js';
import { Database, type Tx } from '../database.js';
import { attachment, denied, invalid, invisible, uploadedFileName } from '../http.js';
import { Workflow } from '../workflow.js';
import { ExportService } from '../exports/export.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { digest, mime } from './batch-data.js';
import { evidenceFileView, evidenceMetadata } from './evidence.js';
import { WorkbookCpu } from '../jobs/workbook-cpu.js';
import { appealActivityScope } from './appeals.js';
import { approvedOrigin } from './read-ledger.js';

type Upload = { originalname: string; mimetype: string; buffer: Buffer };
type Fields = { purpose: EvidencePurpose; activity_id?: string; target_id?: string; source_file_id?: string };
const purposes: EvidencePurpose[] = ['hours_evidence', 'incident_evidence', 'appeal_evidence', 'redacted_evidence'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function fields(body: Record<string, unknown>): Fields {
  const input: Fields = { purpose: body.purpose as EvidencePurpose };
  if (!purposes.includes(input.purpose)) invalid('purpose', '请选择有效的附件用途');
  for (const [key, value] of Object.entries(body)) {
    if (key === 'purpose') continue;
    if (key !== 'activity_id' && key !== 'target_id' && key !== 'source_file_id') invalid(key, '未知的上传参数');
    if (typeof value !== 'string' || !uuid.test(value)) invalid(key, '标识无效');
    input[key] = value.toLowerCase();
  }
  if (input.purpose === 'redacted_evidence') {
    if (!input.target_id || !input.source_file_id) invalid('source_file_id', '处理后副本需要关联异常和原件');
  } else if (input.source_file_id) invalid('source_file_id', '仅处理后副本可指定原件');
  if (input.purpose === 'hours_evidence' || input.purpose === 'incident_evidence') {
    if (input.target_id) invalid('target_id', '提交业务时绑定此附件');
  }
  if (!input.target_id && !input.activity_id) invalid('activity_id', '请选择关联活动');
  return input;
}

async function uploadActivity(tx: Tx, actor: Actor, input: Fields) {
  let id = input.activity_id;
  if (input.purpose === 'redacted_evidence') {
    if (!staff(actor)) return invisible();
    const source = await tx.evidenceFile.findFirst({ where: { id: input.source_file_id, purpose: 'incident_evidence',
      incident_id: input.target_id }, select: { activity_id: true } });
    if (!source) invalid('source_file_id', '原件不属于该异常');
    id = source.activity_id;
  } else if (input.purpose === 'appeal_evidence') {
    const student_id = studentId(actor);
    if (input.target_id) {
      const where = { id: input.target_id, student_id };
      const row = await tx.incident.findFirst({ where: { ...where, status: 'confirmed' }, select: { activity_id: true } })
        ?? await tx.hourRecord.findFirst({ where: { ...where, ...approvedOrigin }, select: { activity_id: true } })
        ?? invisible();
      id = row.activity_id;
    } else if (!await tx.activity.count({ where: { id, ...appealActivityScope(student_id) } })) invisible();
  }
  if (input.activity_id && input.activity_id !== id) invalid('activity_id', '附件对象与活动不匹配');
  return id!;
}

function readableEvidence(actor: Actor, id: string): Prisma.EvidenceFileWhereInput {
  const OR: Prisma.EvidenceFileWhereInput[] = [];
  const uploader = { uploaded_by: actor.account_id };
  if (staff(actor) || actor.roles.includes('organizer')) {
    const managed = { activity: managedScope(actor) };
    OR.push({ ...managed, purpose: { in: ['hours_evidence', 'incident_evidence'] }, ...uploader },
      { ...managed, purpose: 'hours_evidence', batch_id: { not: null } },
      { ...managed, purpose: 'incident_evidence', incident: staff(actor) ? { isNot: null } : { status: { not: 'pending' } } },
      { ...managed, purpose: 'appeal_evidence', appeal: staff(actor) ? { isNot: null } : { target_type: { in: ['hours', 'missing_hours'] } } });
    if (staff(actor)) OR.push({ ...managed, purpose: 'redacted_evidence' });
  }
  if (actor.student && actor.roles.some(role => role === 'student' || role === 'organizer')) {
    OR.push({ ...uploader, purpose: 'appeal_evidence' }, { purpose: 'redacted_evidence', incident: {
      student_id: actor.student.id, status: { in: ['confirmed', 'revoked'] }, student_visible_file_ids: { has: id },
    } });
  }
  return { id, activity: { deleted_at: null }, OR };
}

@Controller('files')
export class EvidenceController {
  constructor(private db: Database, private workflow: Workflow, private exports: ExportService, private cpu: WorkbookCpu) {}

  @Post() @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5242881, files: 1, fields: 5, fieldSize: 128 } }))
  async upload(@Req() req: SessionRequest, @UploadedFile() file: Upload | undefined, @Body() body: Record<string, unknown>) {
    if (!file) invalid('file', '请选择附件');
    const input = fields(body);
    const name = uploadedFileName(file.originalname);
    const self = input.purpose === 'appeal_evidence', copy = input.purpose === 'redacted_evidence';
    const activity_id = await uploadActivity(this.db, req.actor, input);
    if (!self && !copy && !await this.db.activity.count({ where: { id: activity_id, ...managedScope(req.actor) } })) invisible();
    const content_type = await this.cpu.run('evidence', name, file.buffer, file.mimetype);
    return this.workflow.run(req, { activityId: activity_id }, self ? 'self' : copy ? 'review' : 'manage', async (tx, _, actor) => {
      if (self || copy) await uploadActivity(tx, actor, input);
      const row = await tx.evidenceFile.create({ data: { ...input, activity_id, uploaded_by: actor.account_id, name,
        content_type, size: file.buffer.length, contents: new Uint8Array(file.buffer), ...(copy && { incident_id: input.target_id }) },
        select: evidenceMetadata });
      await audit(tx, { actor_id: actor.account_id, action: 'upload', resource_type: 'evidence_file', resource_id: row.id,
        after: { purpose: input.purpose, activity_id, target_id: input.target_id, source_file_id: input.source_file_id, content_type, size: row.size } });
      return evidenceFileView(row);
    }, undefined, { ...input, name, content_type, digest: digest(file.buffer) });
  }

  @Get(':id/download') @Header('Cache-Control', 'private, no-store')
  async download(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Res({ passthrough: true }) res: Response) {
    const evidence = await this.db.evidenceFile.findFirst({ where: readableEvidence(req.actor, id),
      select: { name: true, content_type: true, contents: true } });
    if (evidence) return attachment(res, { buffer: Buffer.from(evidence.contents), fileName: evidence.name, contentType: evidence.content_type });

    const legacy = { id, purpose: { in: ['hour_error_report', 'hour_import_source'] } };
    if (staff(req.actor) || req.actor.roles.includes('organizer')) {
      const file = await this.db.hourImportFile.findFirst({ where: { ...legacy, activity: managedScope(req.actor) },
        select: { name: true, contents: true } });
      if (file) return attachment(res, { buffer: Buffer.from(file.contents), fileName: file.name, contentType: mime });
    } else if (await this.db.hourImportFile.count({ where: legacy })) denied();

    return attachment(res, await this.exports.download(req, id, { auditMissing: false }));
  }
}
