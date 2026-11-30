import { Logger } from '@nestjs/common';
import { Database } from '../database.js';
import { Prisma } from '../generated/prisma/client.js';

export type ImportClaim = { id: string; version: number; validation_lease_until: Date };
type Table = 'student_import_batch' | 'hour_import_batch';

// One validation per kind and process. A crashed process relinquishes its batch after two
// minutes. Every final write fences on the exact lease and version returned by PostgreSQL.
export class ImportValidationQueue {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;

  constructor(private db: Database, private table: Table, private validate: (claim: ImportClaim) => Promise<void>,
    private fail: (claim: ImportClaim) => Promise<unknown>) {}

  start() {
    if (this.timer) return this.wake();
    this.timer = setInterval(() => this.wake(), 3000);
    this.timer.unref();
    this.wake();
  }

  wake() {
    if (this.stopped || this.active) return;
    this.active = this.drain().catch(error => Logger.error({ worker: this.table, error: error.name }))
      .finally(() => { this.active = undefined; });
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.active;
  }

  private async drain() {
    const table = Prisma.raw(this.table);
    while (!this.stopped) {
      const [claim] = await this.db.$queryRaw<ImportClaim[]>`
        UPDATE ${table} AS batch SET validation_lease_until=clock_timestamp()+interval '2 minutes'
        FROM (SELECT id FROM ${table} WHERE status='validating'
          AND (validation_lease_until IS NULL OR validation_lease_until <= clock_timestamp())
          ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) AS next
        WHERE batch.id=next.id RETURNING batch.id,batch.version,batch.validation_lease_until`;
      if (!claim) return;
      try { await this.validate(claim); }
      catch (error) {
        Logger.error({ worker: this.table, batch: claim.id, error: error instanceof Error ? error.name : 'UnknownError' });
        await this.fail(claim);
      }
    }
  }
}
