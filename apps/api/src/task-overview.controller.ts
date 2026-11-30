import { Controller, Get, Header, Req } from '@nestjs/common';
import { staff } from './activities/read.js';
import type { SessionRequest } from './auth/session.guard.js';
import { Database } from './database.js';
import { denied, envelope } from './http.js';

@Controller('admin/task-overview')
export class TaskOverviewController {
  constructor(private db: Database) {}
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async overview(@Req() req: SessionRequest) {
    if (!staff(req.actor)) denied();
    return this.db.$transaction(async tx => {
      const [counts] = await tx.$queryRaw<{ activity_reviews: number; hour_batches: number; correction_groups: number;
        incidents: number; appeals: number }[]>`
        SELECT (SELECT count(*)::int FROM activity_review WHERE status='pending') AS activity_reviews,
          (SELECT count(*)::int FROM hour_import_batch WHERE status='pending_review') AS hour_batches,
          (SELECT count(*)::int FROM hour_correction_group WHERE status='pending_review') AS correction_groups,
          (SELECT count(*)::int FROM incident WHERE status='pending') AS incidents,
          (SELECT count(*)::int FROM hour_appeal WHERE status='pending') AS appeals`;
      const items = await tx.$queryRaw<{ id: string; title: string; revision: number }[]>`
        SELECT r.id, s.content->>'title' AS title, r.revision
        FROM activity_review r JOIN activity_revision s USING (activity_id,revision)
        WHERE r.status='pending' ORDER BY r.created_at DESC,r.id LIMIT 3`;
      return envelope({ ...counts, items });
    }, { isolationLevel: 'RepeatableRead' });
  }
}
