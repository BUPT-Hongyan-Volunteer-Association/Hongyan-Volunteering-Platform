import { reconcileHours } from './reconciliation.js';
import { approvedOrigin } from './read-ledger.js';
import { Body, CallHandler, CanActivate, Controller, ExecutionContext, Get, HttpCode, Injectable, Param, ParseUUIDPipe, PayloadTooLargeException,
  Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import type { ActivityInput, HourBatchReviewDecision, HourBatchSubmit, ReasonAction, VersionAction } from '@hongyan/contracts/types';
import type { SessionRequest } from '../auth/session.guard.js';
import { audit } from '../audit.js';
import { bindEvidence, withEvidenceFiles } from './evidence.js';
import { Database, json } from '../database.js';
import { denied, envelope, invalid, isUuid, invisible, checkVersion, wrongState, uploadedFileName } from '../http.js';
import { managedScope, pagination, staff } from '../activities/read.js';
import { Workflow } from '../workflow.js';
import { validate } from '../validation.js';
import { batchSummaries, batchView, digest, emptySummary, mime } from './batch-data.js';
import { HourValidationWorker } from './validation-worker.js';
import { requestVoid, reviewBatch, submitBatch } from './batch-review.js';
import { validScheduleRevision } from './values.js';

const maxSize = 5242880;
const statuses = ['validating','invalid','ready','pending_review','approved','rejected','failed'];
const metadataOnly = { id: true, name: true, size: true, purpose: true, created_at: true } as const;
type QueryValues = Record<string,string>;
type Upload = { originalname: string; buffer: Buffer };
@Injectable()
class HourWorkbookFile extends FileInterceptor('file', { limits: { fileSize: maxSize + 1, files: 1, fields: 64, fieldSize: 8192 } }) {
  async intercept(context: ExecutionContext, next: CallHandler) {
    try { return await super.intercept(context,next); }
    catch (error) {
      if (error instanceof PayloadTooLargeException) return invalid('file','工作簿不能超过 5 MB');
      throw error;
    }
  }
}
function choice(value: unknown, field: string, choices: string[]) {
  if (typeof value !== 'string' || !choices.includes(value)) return invalid(field,'不支持的选项');
  return value;
}
function options(body: Record<string,unknown>) {
  const allowed = ['mode','schedule_revision','previous_batch_id','source_description','evidence_file_ids'];
  for (const key of Object.keys(body)) if (!allowed.includes(key)) invalid(key,'未知的上传参数');
  const mode = choice(body.mode,'mode',['new','correction']);
  const revision = body.schedule_revision;
  if (revision !== undefined && (mode !== 'new' || typeof revision !== 'string' || !/^[1-9]\d*$/.test(revision)
    || !validScheduleRevision(Number(revision)))) invalid('schedule_revision','仅新增模式可指定正整数安排版本');
  const previous = body.previous_batch_id, description = body.source_description;
  if (previous !== undefined && !isUuid(previous)) return invalid('previous_batch_id','批次 ID 无效');
  if (description !== undefined && (typeof description !== 'string' || !description.trim() || [...description].length > 2000)) return invalid('source_description','说明须为 1 至 2000 字');
  const evidence = body.evidence_file_ids === undefined ? [] : [body.evidence_file_ids].flat();
  if (!evidence.every(isUuid)) return invalid('evidence_file_ids','附件 ID 无效');
  return { mode, ...(revision && { schedule_revision: Number(revision) }), ...(previous && { previous_batch_id: previous }),
    ...(description && { source_description: description }), ...(evidence.length && { evidence_file_ids: [...new Set(evidence)] }) };
}

@Injectable()
export class HourUploadScope implements CanActivate {
  constructor(private db: Database) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<SessionRequest>();
    const id = req.params.id;
    if (!isUuid(id)) return invalid('id','活动 ID 无效');
    if (!await this.db.activity.findFirst({ where: { id, ...managedScope(req.actor) }, select: { id: true } })) return invisible();
    return true;
  }
}

@Controller()
export class HourBatchesController {
  constructor(private db: Database, private commands: Workflow, private worker: HourValidationWorker) {}
  @Post('organizer/activities/:id/hour-imports') @HttpCode(202)
  @UseGuards(HourUploadScope)
  @UseInterceptors(HourWorkbookFile)
  async upload(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest,
    @UploadedFile() file: Upload | undefined, @Body() body: Record<string,unknown>) {
    if (!file || !/\.xlsx$/i.test(file.originalname) || file.buffer.length > maxSize) return invalid('file','只接受不超过 5 MB 的 .xlsx 工作簿');
    const source_file_name = uploadedFileName(file.originalname);
    const source_hash = digest(file.buffer);
    const input = options(body);
    const response = await this.commands.runScopedActivity(req, id, 'manage', async (tx, actor) => {
      const { mode, ...fields } = input;
      if (fields.previous_batch_id && !await tx.hourImportBatch.findFirst({
        where: { id: fields.previous_batch_id, activity_id: id }, select: { id: true },
      })) return invisible();
      const activity = await tx.activity.findUniqueOrThrow({
        where: { id }, select: { activity_code: true, published_revision: true, working_revision: true },
      });
      const revision = mode === 'new' ? fields.schedule_revision ?? activity.published_revision : undefined;
      // 历史补录核对指定的获批安排，批次标题沿用当前展示版本。
      const displayRevision = activity.published_revision ?? activity.working_revision;
      const revisions = await tx.activityRevision.findMany({
        where: { activity_id: id, revision: { in: revision ? [revision, displayRevision] : [displayRevision] } },
        select: { revision: true, revision_state: true, content: true },
      });
      if (mode === 'new' && !revisions.some(item => item.revision === revision && item.revision_state === 'approved')) {
        return invalid('schedule_revision','活动没有对应的获批安排');
      }
      const display = revisions.find(item => item.revision === displayRevision);
      const fileRow = await tx.hourImportFile.create({ data: { activity_id:id, name:source_file_name, size:file.buffer.length,
        purpose:'hour_import_source', contents:new Uint8Array(file.buffer) }, select:{id:true} });
      const batchId = randomUUID();
      const batch = await tx.hourImportBatch.create({ data: { id:batchId, activity_id:id, source_file_id:fileRow.id, mode,
        submitted_by:actor.account_id, validation_by:actor.account_id, summary:emptySummary(),
        metadata:json({ ...fields, source_file_name, source_hash, batch_code:'H-'+batchId, activity_code:activity.activity_code,
          activity_title:(display?.content as unknown as ActivityInput)?.title ?? activity.activity_code,
          ...(revision && { schedule_revision:revision }) }) } });
      const evidence_files = await bindEvidence(tx, fields.evidence_file_ids, {
        purpose: 'hours_evidence', accountId: actor.account_id, activityId: id, businessId: batchId,
      });
      await audit(tx, { actor_id: actor.account_id, action: 'upload', resource_type: 'hour_batch', resource_id: batchId,
        after: { activity_id: id, source_file_id: fileRow.id, evidence_file_ids: evidence_files.map(file => file.id) } });
      return batchView({ ...batch, evidence_files });
    }, undefined, { ...input, source_file_name, source_hash });
    this.worker.wake();
    return response;
  }

  @Get('organizer/activities/:id/hour-imports')
  async list(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: QueryValues) {
    return this.page(req, query, id, 'activity');
  }

  @Get('admin/hour-imports')
  async queue(@Req() req: SessionRequest, @Query() query: QueryValues) {
    return this.page(req, query, query.activity_id, 'review');
  }

  @Get('hour-import-summaries')
  summaries(@Req() req: SessionRequest, @Query() query: QueryValues) {
    if (query.scope !== 'review' && query.scope !== 'activity') invalid('scope', '请选择批次范围');
    return this.page(req, query, query.activity_id, query.scope, true);
  }

  private page(req: SessionRequest, query: QueryValues, id: string | undefined, scope: 'activity' | 'review', summary = false) {
    if (scope === 'review' && !staff(req.actor)) denied();
    if ((scope === 'activity' || id !== undefined) && !isUuid(id))
      invalid('activity_id', '活动 ID 无效');
    const {page,page_size,skip} = pagination(query);
    const status = query.status === undefined ? undefined : choice(query.status,'status',statuses);
    const mode = query.mode === undefined ? undefined : choice(query.mode,'mode',['new','correction','void']);
    return this.db.$transaction(async (tx) => {
      if (scope === 'activity' && !await tx.activity.findFirst({where:{id,...managedScope(req.actor)},select:{id:true}})) return invisible();
      const where = {activity_id:id,status,mode};
      const total = await tx.hourImportBatch.count({ where });
      const window = { where, skip, take: page_size, orderBy: [{ created_at: 'desc' as const }, { id: 'desc' as const }] };
      const items = summary
        ? await batchSummaries(tx, (await tx.hourImportBatch.findMany({ ...window, select: { id: true } })).map(row => row.id))
        : (await tx.hourImportBatch.findMany(window)).map(batchView);
      return envelope({ items, total, page, page_size });
    },{isolationLevel:'RepeatableRead'});
  }

  @Get('hour-imports/:id')
  async detail(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const batch = await this.db.hourImportBatch.findFirst({ where: { id, activity: managedScope(req.actor) },
      include: withEvidenceFiles });
    return envelope(batchView(batch ?? invisible()));
  }

  @Get('organizer/activities/:id/hour-imports/:batch_id/reconciliation')
  async reconciliation(@Param('id', ParseUUIDPipe) id: string, @Param('batch_id', ParseUUIDPipe) batchId: string,
    @Req() req: SessionRequest, @Query() query: QueryValues) {
    return this.db.$transaction(async tx => envelope(await reconcileHours(tx, req, id, batchId, query)),
      { isolationLevel: 'RepeatableRead' });
  }

  @Get('hour-imports/:id/rows')
  async rows(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: QueryValues) {
    const {page,page_size,skip} = pagination(query);
    const action = query.action === undefined ? undefined : choice(query.action,'action',['add','correct','void','error','skip_identical','review_only']);
    const flag = query.misconduct_requires_review;
    const needs_review = flag === undefined ? undefined : choice(flag,'misconduct_requires_review',['true','false']) === 'true';
    return this.db.$transaction(async (tx) => {
      if (!await tx.hourImportBatch.findFirst({where:{id,activity:managedScope(req.actor)},select:{id:true}})) return invisible();
      const where = {batch_id:id,action,needs_review};
      const total = await tx.hourImportRow.count({where});
      const rows = await tx.hourImportRow.findMany({where,skip,take:page_size,orderBy:{row_number:'asc'},select:{detail:true}});
      return envelope({items:rows.map((row) => row.detail),page,page_size,total});
    },{isolationLevel:'RepeatableRead'});
  }

  @Post('hour-imports/:id/submit') @HttpCode(200)
  async submit(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const batch = await this.db.hourImportBatch.findFirst({
      where: { id, activity: managedScope(req.actor) }, select: { activity_id: true },
    });
    if (!batch) invisible();
    const input = validate<HourBatchSubmit>('hour_batch_submit', req.body);
    return this.commands.runScopedActivity(req, batch.activity_id, 'manage', (tx, actor, reauthorize) =>
      submitBatch(tx, batch.activity_id, id, input, actor, req.receivedAt, reauthorize));
  }

  @Post('admin/hour-imports/:id/decision') @HttpCode(200)
  async decision(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    if (!staff(req.actor)) denied();
    const batch = await this.db.hourImportBatch.findUnique({ where: { id }, select: { activity_id: true } });
    if (!batch) invisible();
    const input = validate<HourBatchReviewDecision>('hour_batch_review_decision', req.body);
    return this.commands.runScopedActivity(req, batch.activity_id, 'review', (tx, actor, reauthorize) =>
      reviewBatch(tx, batch.activity_id, id, input, actor, req.receivedAt, reauthorize));
  }

  @Post('organizer/hour-records/:id/void-requests')
  async voidRequest(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const record = await this.db.hourRecord.findFirst({
      where: { id, activity: managedScope(req.actor), ...approvedOrigin }, select: { activity_id: true },
    });
    if (!record) invisible();
    const input = validate<ReasonAction>('reason_action', req.body);
    return this.commands.runScopedActivity(req, record.activity_id, 'manage', (tx, actor, reauthorize) =>
      requestVoid(tx, record.activity_id, id, input, actor, req.receivedAt, reauthorize));
  }

  @Post('hour-imports/:id/retry') @HttpCode(202)
  async retry(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const batch = await this.db.hourImportBatch.findFirst({
      where: { id, activity: managedScope(req.actor) }, select: { activity_id: true },
    });
    if (!batch) invisible();
    const response = await this.commands.runScopedActivity(req, batch.activity_id, 'manage', async (tx, _actor, reauthorize) => {
      const { expected_version } = validate<VersionAction>('version_action', req.body);
      const [current] = await tx.$queryRaw<{ version: number; status: string }[]>`
        SELECT version, status FROM hour_import_batch
        WHERE id = ${id}::uuid AND activity_id = ${batch.activity_id}::uuid FOR UPDATE`;
      const actor = await reauthorize();
      if (!current) invisible();
      checkVersion(current.version, expected_version);
      if (current.status !== 'failed') wrongState();
      return batchView(await tx.hourImportBatch.update({
        where: { id }, include: withEvidenceFiles,
        data: { status: 'validating', retry_count: { increment: 1 }, version: { increment: 1 },
          validation_by: actor.account_id, summary: emptySummary() },
      }));
    });
    this.worker.wake();
    return response;
  }

  @Get('hour-imports/:id/error-report')
  async report(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    const batch = await this.db.hourImportBatch.findFirst({where:{id,activity:managedScope(req.actor)},
      select:{report:{select:metadataOnly}}});
    if (!batch?.report) return invisible();
    return envelope({...batch.report,content_type:mime});
  }
}
