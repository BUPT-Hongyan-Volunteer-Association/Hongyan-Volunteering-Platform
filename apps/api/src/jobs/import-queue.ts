import { Logger } from '@nestjs/common';
import { Database } from '../database.js';
import { Prisma } from '../generated/prisma/client.js';

export type ImportClaim = { id: string; version: number; validation_lease_until: Date };
type Table = 'student_import_batch' | 'hour_import_batch';

// One live lease per kind across all application instances. A crashed process relinquishes its batch after two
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
    if (this.stopped || this.active) return this.active;
    this.active = this.drain().catch(error => Logger.error({ worker: this.table, error: error.name }))
      .finally(() => { this.active = undefined; });
    return this.active;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.active;
  }

  private async drain() {
    const table = Prisma.raw(this.table);
    while (!this.stopped) {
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
