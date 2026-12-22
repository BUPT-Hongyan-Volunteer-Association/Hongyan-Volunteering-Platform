import { WorkerLoop } from '../jobs/queue.js';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Database, readSnapshot } from '../database.js';
import { WorkbookCpu } from '../jobs/workbook-cpu.js';
import { withExportRows, writeExportRows } from './row-file.js';
import { exportContent, exportMime, exportedScope } from './export-data.js';

const expiryMs = 24 * 60 * 60 * 1000;
const pollMs = 2000;
const cleanupMs = 10 * 60 * 1000;
const staleMs = 30 * 60 * 1000;

@Injectable()
export class ExportWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ExportWorker.name);
  private readonly queue = new WorkerLoop();
  private readonly expiry = new WorkerLoop();

  constructor(private db: Database, private cpu: WorkbookCpu) {}

  onApplicationBootstrap() {
    this.queue.start(pollMs, () => this.wake());
    this.expiry.start(cleanupMs, () => this.expiry.run(() => this.cleanup()));
    this.wake();
  }

  async onModuleDestroy() {
    await Promise.all([this.queue.stop(), this.expiry.stop()]);
  }

  wake() {
    void this.queue.run(() => this.drain().catch(error =>
      this.logger.error({ worker: 'export', error: error.name })));
  }

  private async drain() {
    while (!this.queue.stopped) {
      const claim = await this.db.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM export_job
          WHERE status = 'pending' OR (status = 'running' AND updated_at < ${new Date(Date.now() - staleMs)})
          ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        if (!row) return undefined;
        return tx.exportJob.update({
          where: { id: row.id },
          data: { status: 'running', version: { increment: 1 } },
          select: { id: true, version: true, scope: true },
        });
      });
      if (!claim) return;
      try {
        const { buffer, fileName } = await withExportRows(async file => {
          const content = await this.db.$transaction(tx => exportContent(tx, exportedScope(claim), file),
            { ...readSnapshot, timeout: 60_000 });
          if (content.sheet.rows.length) {
            await writeExportRows(file, content.sheet.rows);
            content.sheet.rows = [];
          }
          return { buffer: await this.cpu.run('export', content.sheet, file.fd), fileName: content.fileName };
        });
        await this.db.exportJob.updateMany({
          where: { id: claim.id, status: 'running', version: claim.version },
          data: {
            status: 'ready',
            version: { increment: 1 },
            file_name: process.env.HY_TRIAL === '1' ? '【测试】' + fileName : fileName,
            content_type: exportMime,
            size: buffer.length,
            contents: buffer,
            expires_at: new Date(Date.now() + expiryMs),
            error_message: null,
          },
        });
      } catch (error) {
        this.logger.error({ worker: 'export', job: claim.id, error: error instanceof Error ? error.name : 'UnknownError' });
        await this.db.exportJob.updateMany({
          where: { id: claim.id, status: 'running', version: claim.version },
          data: { status: 'failed', version: { increment: 1 }, error_message: '文件生成失败，请重新导出' },
        });
      }
    }
  }

  private async cleanup() {
    try {
      await this.db.exportJob.updateMany({
        where: { OR: [
          { status: 'ready', expires_at: { lte: new Date() } },
          { status: 'expired', contents: { not: null } },
        ] },
        data: { status: 'expired', contents: null, version: { increment: 1 } },
      });
    } catch (error) {
      this.logger.error({ worker: 'export-expiry', error: error instanceof Error ? error.name : 'UnknownError' });
    }
  }
}
