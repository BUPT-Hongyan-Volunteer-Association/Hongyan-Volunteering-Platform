import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { FieldError } from '@hongyan/contracts/types';
import { managedScope } from '../activities/read.js';
import { validRoleAt } from '../auth/account-access.js';
import { Database, json, type Tx } from '../database.js';
import { BusinessError, denied } from '../http.js';
import { ImportValidationQueue, type ImportClaim } from '../jobs/import-queue.js';
import { WorkbookCpu } from '../jobs/workbook-cpu.js';
import { previewActivityHours } from './preview-context.js';
import { emptySummary, type SourceInfo } from './batch-data.js';
import { warningSnapshot } from './warnings.js';

async function validationActor(tx: Tx, accountId: string) {
  const account = await tx.account.findUnique({ where: { id: accountId, active: true, must_change_password: false },
    select: { id: true, username: true, display_name: true,
      roles: { where: validRoleAt(new Date()), select: { role: true } } } });
  if (!account) return denied();
  return { account_id: account.id, username: account.username, display_name: account.display_name,
    roles: account.roles.map(role => role.role), must_change_password: false };
}

@Injectable()
export class HourValidationWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly queue: ImportValidationQueue;
  constructor(private db: Database, private cpu: WorkbookCpu) {
    this.queue = new ImportValidationQueue(db, 'hour_import_batch', claim => this.validate(claim), claim =>
      db.hourImportBatch.updateMany({ where: { ...claim, status: 'validating' }, data: {
        status: 'failed', version: { increment: 1 }, validation_lease_until: null,
        summary: { ...emptySummary(), error_message: '系统校验未完成，可在原批次重试' },
      } }));
  }
  onApplicationBootstrap() { this.queue.start(); }
  wake() { this.queue.wake(); }
  onModuleDestroy() { return this.queue.stop(); }

  private async validate(claim: ImportClaim) {
    const batch = await this.db.hourImportBatch.findFirst({ where: { ...claim, status: 'validating' }, include: { source: true } });
    if (!batch) return;
    if (!batch.source) throw new Error('导入批次缺少源文件');
    const info = batch.metadata as unknown as SourceInfo;
    let summary: object, errors: FieldError[], rows: Awaited<ReturnType<typeof previewActivityHours>>['rows'] = [];
    try {
      const book = await this.cpu.run('hours', batch.source.name, batch.source.contents);
      const preview = await this.db.$transaction(async tx => {
        const actor = await validationActor(tx, batch.validation_by);
        return previewActivityHours(tx, actor, batch.activity_id, { book }, {
          mode: batch.mode === 'new' ? 'new' : 'correction', now: new Date(), schedule_revision: info.schedule_revision,
        });
      }, { isolationLevel: 'RepeatableRead', timeout: 60000 });
      const { rows: evaluated, ...fields } = preview;
      rows = evaluated;
      errors = rows.flatMap(row => row.errors);
      summary = { ...fields, ...warningSnapshot(fields.warnings), ...(errors.length && { error_message: '请按错误报告修正后重新上传' }) };
    } catch (error) {
      if (!(error instanceof BusinessError) || error.getStatus() !== 422) throw error;
      errors = (error.getResponse() as { details?: FieldError[] }).details ??
        [{ field: 'file', code: 'validation_error', message: error.message }];
      summary = { ...emptySummary(), error_message: error.message + '；请修正后重新上传' };
    }
    const contents = errors.length ? await this.cpu.run('errorReport', errors) : undefined;
    await this.db.$transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM hour_import_batch WHERE id=${claim.id}::uuid AND status='validating'
        AND version=${claim.version} AND validation_lease_until=${claim.validation_lease_until} FOR UPDATE`;
      if (!locked.length) return;
      const actor = await validationActor(tx, batch.validation_by);
      if (!await tx.activity.count({ where: { id: batch.activity_id, ...managedScope(actor) } })) denied();
      for (let offset = 0; offset < rows.length; offset += 250) {
        await tx.hourImportRow.createMany({ data: rows.slice(offset, offset+250).map(row => ({
          batch_id: batch.id, row_number: row.row_number, action: row.action,
          needs_review: !!row.misconduct_requires_review, detail: json(row),
        })) });
      }
      const report = contents && await tx.hourImportFile.create({ data: { activity_id: batch.activity_id,
        purpose: 'hour_error_report', name: info.batch_code + '-校验错误.xlsx', size: contents.byteLength,
        contents: new Uint8Array(contents) }, select: { id: true } });
      await tx.hourImportBatch.update({ where: { id: batch.id }, data: { report_file_id: report?.id,
        validation_lease_until: null, status: errors.length ? 'invalid' : 'ready',
        version: { increment: 1 }, summary: json({ ...summary, progress: 100 }) } });
    }, { timeout: 60000 });
  }
}
