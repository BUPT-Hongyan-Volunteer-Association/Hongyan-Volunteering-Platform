import { createHash, randomUUID } from 'node:crypto';
import { Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Prisma, StudentImportBatch } from '../generated/prisma/client.js';
import { hashPassword } from '../auth/password.js';
import type { SessionRequest } from '../auth/session.guard.js';
import { pagination } from '../activities/read.js';
import { Database, type Tx } from '../database.js';
import { BusinessError, invalid, invisible, checkVersion } from '../http.js';
import {
  counts,
  evaluateRows,
  importConflict,
  maxImportBytes,
  profileMatches,
  type EvaluatedRow,
  type ExistingStudent,
  type FieldIssue,
} from './import.js';
import { audit } from '../audit.js';
import { WorkbookCpu } from '../jobs/workbook-cpu.js';
import { ImportValidationQueue, type ImportClaim } from '../jobs/import-queue.js';
import { Workflow } from '../workflow.js';

export interface UploadedStudentFile {
  buffer: Buffer;
  originalname: string;
}

interface CommitInput {
  expected_version: number;
  source_hash: string;
}

const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

/** 新增账号的初始密码为学号后六位，与既有登录服务保持一致。 */
const initialPassword = (student_no: string) => student_no.slice(-6);

async function hashAccounts(student_nos: string[]) {
  const hashes = new Map<string, string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, student_nos.length) }, async () => {
    while (cursor < student_nos.length) {
      const student_no = student_nos[cursor++]!;
      hashes.set(student_no, await hashPassword(initialPassword(student_no)));
    }
  });
  await Promise.all(workers);
  return hashes;
}

const omitWorkbook = { source_data: true } as const;

function importView(batch: Omit<StudentImportBatch, 'source_data'>) {
  return {
    id: batch.id,
    version: batch.version,
    status: batch.status,
    source_hash: batch.source_hash,
    row_count: batch.row_count,
    created_count: batch.created_count,
    skipped_count: batch.skipped_count,
    error_count: batch.error_count,
    ...(batch.error_message && { error_message: batch.error_message }),
    created_at: batch.created_at.toISOString(),
    updated_at: batch.updated_at.toISOString(),
  };
}

function rowView(row: {
  row_number: number;
  action: string;
  student_no: string | null;
  name: string | null;
  grade: string | null;
  class_name: string | null;
  college: string | null;
  raw_values: Prisma.JsonValue;
  errors: Prisma.JsonValue;
  resulting_account_status: string | null;
}) {
  return {
    row_number: row.row_number,
    action: row.action,
    ...(row.student_no && { student_no: row.student_no }),
    ...(row.name && { name: row.name }),
    ...(row.grade && { grade: row.grade }),
    ...(row.class_name && { class_name: row.class_name }),
    ...(row.college && { college: row.college }),
    errors: row.errors as unknown as FieldIssue[],
    raw_values: row.raw_values as Record<string, string>,
    ...(row.resulting_account_status && {
      resulting_account_status: row.resulting_account_status,
    }),
  };
}

@Injectable()
export class StudentImportService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly queue: ImportValidationQueue;
  constructor(private readonly db: Database, private readonly workflow: Workflow, private readonly cpu: WorkbookCpu) {
    this.queue = new ImportValidationQueue(db, 'student_import_batch', claim => this.validate(claim), claim =>
      db.studentImportBatch.updateMany({ where: { ...claim, status: 'validating' }, data: { status: 'failed',
        error_message: '系统校验失败，请重试或重新上传', version: { increment: 1 }, validation_lease_until: null } }));
  }
  onApplicationBootstrap() { this.queue.start(); }
  onModuleDestroy() { return this.queue.stop(); }

  private async loadExisting(tx: Tx, student_nos: string[]) {
    const unique = [...new Set(student_nos)];
    const existing = new Map<string, ExistingStudent>();
    const records = await tx.student.findMany({
      where: { student_no: { in: unique } },
      select: { student_no: true, grade: true, class_name: true, college: true,
        account: { select: { display_name: true, active: true } } },
    });
    for (const record of records)
      existing.set(record.student_no, {
        has_record: true,
        name: record.account.display_name,
        grade: record.grade,
        class_name: record.class_name,
        college: record.college,
        status: record.account.active ? 'active' : 'inactive',
      });
    const accounts = await tx.account.findMany({
      where: { username: { in: unique }, student: null },
      select: { username: true },
    });
    for (const account of accounts)
      if (!existing.has(account.username))
        existing.set(account.username, { has_record: false });
    return existing;
  }

  async create(req: SessionRequest, file: UploadedStudentFile | undefined) {
    if (!file) invalid('file', '请选择学生建档模板 .xlsx 文件');
    if (!/\.xlsx$/i.test(file.originalname ?? ''))
      invalid('file', '仅支持 .xlsx 格式的学生建档模板');
    if (!file.buffer?.length) invalid('file', '文件内容为空');
    if (file.buffer.length > maxImportBytes)
      invalid('file', '文件不得超过 5 MB（5,242,880 字节）');
    if (file.buffer[0] !== 0x50 || file.buffer[1] !== 0x4b)
      invalid('file', '文件不是有效的 .xlsx 工作簿');
    const source_hash = sha256(file.buffer);
    const source_name = file.originalname;
    let batchId = '';
    const response = await this.workflow.run(
      req, null, 'review',
      async (tx) => {
        const batch = await tx.studentImportBatch.create({
          omit: omitWorkbook,
          data: {
            status: 'validating',
            source_hash,
            source_name,
            source_data: new Uint8Array(file.buffer),
            created_by: req.actor.account_id,
          },
        });
        batchId = batch.id;
        return importView(batch);
      },
      undefined, { source_hash, source_name },
    );
    if (batchId) this.queue.wake();
    return response;
  }

  private async validate(claim: ImportClaim) {
    const batchId = claim.id;
    const batch = await this.db.studentImportBatch.findFirst({ where: { ...claim, status: 'validating' }, select: { source_data: true } });
    if (!batch) return;
    const parsed = await this.cpu.run('student', batch.source_data);
    await this.db.$transaction(async tx => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM student_import_batch WHERE id=${batchId}::uuid AND status='validating'
        AND version=${claim.version} AND validation_lease_until=${claim.validation_lease_until} FOR UPDATE`;
      if (!locked.length) return;
      let evaluated: EvaluatedRow[] = [];
      let summary = { created_count: 0, skipped_count: 0, error_count: 0 };
      if (parsed.rows.length) {
        const existing = await this.loadExisting(tx,
          parsed.rows.flatMap((row) => (row.values.student_no ? [row.values.student_no] : [])),
        );
        evaluated = evaluateRows(parsed.rows, existing);
        summary = counts(evaluated);
      }
      await tx.studentImportRow.deleteMany({ where: { batch_id: batchId } });
      if (evaluated.length)
        await tx.studentImportRow.createMany({
          data: evaluated.map((row) => ({
            batch_id: batchId,
            row_number: row.row_number,
            action: row.action,
            student_no: row.values.student_no ?? null,
            name: row.values.name ?? null,
            grade: row.values.grade ?? null,
            class_name: row.values.class_name ?? null,
            college: row.values.college ?? null,
            raw_values: row.raw_values as Prisma.InputJsonValue,
            errors: row.errors as unknown as Prisma.InputJsonValue,
            resulting_account_status: row.resulting_account_status ?? null,
          })),
        });
      const status = parsed.file_error || summary.error_count ? 'invalid' : 'ready';
      await tx.studentImportBatch.update({
        where: { id: batchId }, select: { id: true },
        data: {
          status, validation_lease_until: null,
          version: { increment: 1 },
          row_count: parsed.row_count,
          ...summary,
          error_message: parsed.file_error ?? null,
        },
      });
    }, { isolationLevel: 'RepeatableRead', timeout: 60_000 });
  }

  async get(id: string) {
    const batch = await this.db.studentImportBatch.findUnique({ where: { id }, omit: omitWorkbook });
    if (!batch) invisible();
    return importView(batch);
  }

  async rows(id: string, query: Record<string, string>) {
    const requested = pagination(query);
    const { page_size } = requested;
    let { page, skip } = requested;
    if (query.errors_only !== undefined && !['true', 'false'].includes(query.errors_only))
      invalid('errors_only', '错误行筛选值无效');
    const row = query.locate_row === undefined ? undefined : Number(query.locate_row);
    if (row !== undefined && (!Number.isSafeInteger(row) || row < 2 || row > 1048576))
      invalid('locate_row', '请填写有效的原表行号');
    const where = { batch_id: id, ...(query.errors_only === 'true' && { action: 'error' }) };
    return this.db.$transaction(
      async (tx) => {
        const batch = await tx.studentImportBatch.findUnique({ where: { id }, select: { id: true } });
        if (!batch) invisible();
        if (row !== undefined) {
          if (!await tx.studentImportRow.findFirst({ where: { ...where, row_number: row }, select: { row_number: true } }))
            invalid('locate_row', '当前范围内没有该原表行');
          const before = await tx.studentImportRow.count({ where: { ...where, row_number: { lt: row } } });
          page = Math.floor(before / page_size) + 1;
          skip = (page - 1) * page_size;
        }
        const total = await tx.studentImportRow.count({ where });
        const items =
          skip < total
            ? await tx.studentImportRow.findMany({
                where,
                orderBy: { row_number: 'asc' },
                skip,
                take: page_size,
              })
            : [];
        return { items: items.map(rowView), page, page_size, total };
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  async commit(req: SessionRequest, id: string, input: CommitInput) {
    const select = { status: true, error_count: true, version: true, source_hash: true } as const;
    const batch = await this.db.studentImportBatch.findUnique({ where: { id }, select });
    if (!batch) invisible();
    // 只为匹配的预览准备密码。幂等回放、版本及摘要错误仍由锁内的最新状态决定。
    const ready = batch.status === 'ready';
    const planned = ready && !batch.error_count && batch.version === input.expected_version && batch.source_hash === input.source_hash
      ? await this.db.studentImportRow.findMany({ where: { batch_id: id, action: 'create' }, select: { student_no: true } })
      : [];
    const hashes = await hashAccounts([...new Set(planned.flatMap(row => row.student_no ? [row.student_no] : []))]);
    return this.workflow.run(req, null, 'review', async (tx, _activity, _actor, reauthorize) => {
      await tx.$queryRaw`SELECT id FROM student_import_batch WHERE id=${id}::uuid FOR UPDATE`;
      const current = await tx.studentImportBatch.findUnique({ where: { id }, select });
      if (!current) invisible();
      if (!ready || current.status !== 'ready' || current.error_count)
        throw new BusinessError(409, 'invalid_state', '仅已就绪且无错误的批次可以确认');
      checkVersion(current.version, input.expected_version);
      if (current.source_hash !== input.source_hash)
        throw new BusinessError(409, 'conflict', '源文件摘要与批次不一致，请重新上传后再确认');
      const rows = await tx.studentImportRow.findMany({
        where: { batch_id: id },
        orderBy: { row_number: 'asc' },
      });
      const numbers = [
        ...new Set(rows.flatMap((row) => (row.student_no ? [row.student_no] : []))),
      ].sort();
      // 同一学号在不同批次间串行处理：先写入的批次建档，后写入的批次按相同资料跳过。
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended('student-import:' || student_no, 0))
        FROM unnest(${numbers}::text[]) WITH ORDINALITY AS keys(student_no, ordinal)
        ORDER BY ordinal`;
      await reauthorize();
      const accounts = await tx.account.findMany({
        where: { username: { in: numbers } }, select: { username: true, display_name: true, student: true },
      });
      const profiles = new Map<string, { name: string; grade: string | null; class_name: string | null; college: string | null } | null>(
        accounts.map(account => [account.username, account.student && { ...account.student, name: account.display_name }]));
      const additions: { id: string; student_no: string; name: string; grade: string | null;
        class_name: string | null; college: string | null; password_hash: string }[] = [];
      const conflicts: (FieldIssue & { row?: number })[] = [];
      let skipped = 0;
      for (const row of rows) {
        const student_no = row.student_no;
        if (!student_no) {
          conflicts.push({ field: 'student_no', row: row.row_number, code: 'invalid_row', message: '缺少可导入的学号' });
          continue;
        }
        const existing = profiles.get(student_no);
        if (existing !== undefined) {
          if (existing && profileMatches(row, existing, row.raw_values as Record<string, string>)) skipped++;
          else conflicts.push({ row: row.row_number, ...importConflict(student_no, !!existing) });
          continue;
        }
        const password_hash = hashes.get(student_no);
        if (!row.name || !password_hash) {
          conflicts.push({ field: 'student_no', row: row.row_number, code: 'profile_conflict', message: '建档条件已变化，请重新核对名单' });
          continue;
        }
        const profile = { name: row.name, grade: row.grade, class_name: row.class_name, college: row.college };
        profiles.set(student_no, profile);
        additions.push({ ...profile, id: randomUUID(), student_no, password_hash });
      }
      if (conflicts.length)
        throw new BusinessError(
          409,
          'conflict',
          '存在 ' + conflicts.length + ' 行学生资料冲突，整批未写入',
          conflicts.slice(0, 200),
        );
      for (let offset = 0; offset < additions.length; offset += 500) {
        const chunk = additions.slice(offset, offset + 500);
        await tx.account.createMany({ data: chunk.map(a => ({
          id: a.id, username: a.student_no, display_name: a.name, password_hash: a.password_hash, must_change_password: true,
        })) });
        await tx.roleGrant.createMany({ data: chunk.map(a => ({ account_id: a.id, role: 'student' })) });
        await tx.student.createMany({ data: chunk.map(a => ({
          account_id: a.id, student_no: a.student_no, grade: a.grade, class_name: a.class_name, college: a.college,
        })) });
      }
      const created = additions.length;
      await audit(tx, { actor_id: req.actor.account_id, action: 'commit', resource_type: 'student_import_batch', resource_id: id,
        before: { status: current.status }, after: { status: 'committed', created_count: created, skipped_count: skipped } });
      const updated = await tx.studentImportBatch.update({
        where: { id }, omit: omitWorkbook,
        data: {
          status: 'committed',
          version: { increment: 1 },
          created_count: created,
          skipped_count: skipped,
          error_count: 0,
        },
      });
      return importView(updated);
    });
  }

  async retry(req: SessionRequest, id: string, input: { expected_version: number }) {
    const batch = await this.db.studentImportBatch.findUnique({ where: { id }, select: { id: true } });
    if (!batch) invisible();
    let scheduled = false;
    const response = await this.workflow.run(req, null, 'review', async (tx, _activity, _actor, reauthorize) => {
      await tx.$queryRaw`SELECT id FROM student_import_batch WHERE id=${id}::uuid FOR UPDATE`;
      await reauthorize();
      const current = await tx.studentImportBatch.findUnique({ where: { id }, select: { status: true, version: true } });
      if (!current) invisible();
      if (current.status !== 'failed')
        throw new BusinessError(409, 'invalid_state', '仅系统处理失败的批次可以重试校验');
      checkVersion(current.version, input.expected_version);
      await tx.studentImportRow.deleteMany({ where: { batch_id: id } });
      const updated = await tx.studentImportBatch.update({
        where: { id }, omit: omitWorkbook,
        data: {
          status: 'validating',
          version: { increment: 1 },
          row_count: 0,
          created_count: 0,
          skipped_count: 0,
          error_count: 0,
          error_message: null,
        },
      });
      scheduled = true;
      return importView(updated);
    });
    if (scheduled) this.queue.wake();
    return response;
  }
}
