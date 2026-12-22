import { Logger } from '@nestjs/common';
import type { Database } from '../database.js';
import { Prisma } from '../generated/prisma/client.js';

export type ImportClaim = { id: string; version: number; validation_lease_until: Date };
type Table = 'student_import_batch' | 'hour_import_batch';

// 同一进程的定时和主动唤醒只运行一轮。停止后不接新工作，调用方决定如何等待在途任务。
export class WorkerLoop {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  stopped = false;

  get scheduled() { return !!this.timer && !this.stopped; }

  start(intervalMs: number, tick: () => void) {
    this.timer ??= setInterval(tick, intervalMs).unref();
  }

  run(task: () => Promise<void>) {
    if (this.stopped) return Promise.resolve();
    return this.active ??= task().finally(() => { this.active = undefined; });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    return this.active;
  }
}

// 同类导入跨实例同时只允许一份有效租约。完成和失败回写均核验认领版本和租约。
export class ImportValidationQueue {
  private readonly loop = new WorkerLoop();

  constructor(private db: Database, private table: Table, private validate: (claim: ImportClaim) => Promise<void>,
    private fail: (claim: ImportClaim) => Promise<unknown>) {}

  start() {
    this.loop.start(3000, () => this.wake());
    void this.wake();
  }

  wake() {
    return this.loop.run(() => this.drain().catch(error => Logger.error({ worker: this.table, error: error.name })));
  }

  stop() { return this.loop.stop(); }

  private async drain() {
    const table = Prisma.raw(this.table);
    while (!this.loop.stopped) {
      const claim = await this.db.$transaction(async tx => {
        // Serialize allocation of this kind only. READ COMMITTED gives the claim statement a
        // fresh snapshot after a competing allocator commits. Parsing holds no transaction.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'import-validation-slot/' + this.table}, 0))`;
        const [next] = await tx.$queryRaw<ImportClaim[]>`
          UPDATE ${table} AS batch SET validation_lease_until=clock_timestamp()+interval '2 minutes'
          FROM (SELECT id FROM ${table} WHERE status='validating'
            AND (validation_lease_until IS NULL OR validation_lease_until <= statement_timestamp())
            AND NOT EXISTS (SELECT 1 FROM ${table} WHERE status='validating'
              AND validation_lease_until > statement_timestamp())
            ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) AS candidate
          WHERE batch.id=candidate.id RETURNING batch.id,batch.version,batch.validation_lease_until`;
        return next;
      }, { isolationLevel: 'ReadCommitted' });
      if (!claim) return;
      try { await this.validate(claim); }
      catch (error) {
        Logger.error({ worker: this.table, batch: claim.id, error: error instanceof Error ? error.name : 'UnknownError' });
        await this.fail(claim);
      }
    }
  }
}
