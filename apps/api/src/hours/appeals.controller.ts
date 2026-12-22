import { Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import type { AppealDecision, AppealInput } from '@hongyan/contracts/types';
import { publicActivityStatuses } from '../activities/filters.js';
import { activityPage } from '../activities/list.js';
import { managedScope, pagination, staff } from '../activities/read.js';
import { validate } from '../validation.js';
import { Workflow } from '../workflow.js';
import { studentId, type SessionRequest } from '../auth/session.guard.js';
import { Database } from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { denied, envelope, invalid, isUuid, invisible } from '../http.js';
import { organizerFeedbackTypes } from './events.js';
import { appealActivity, appealActivityScope, appealInclude, appealViews, createAppeal, decideAppeal, openAppealStates, resolutionSources } from './appeals.js';

type QueryValues = Record<string, string>;

@Controller()
export class HourAppealsController {
  constructor(private db: Database, private workflow: Workflow) {}

  @Post('me/appeals')
  create(@Req() req: SessionRequest) {
    studentId(req.actor);
    const input = validate<AppealInput>('appeal_input', req.body);
    if (input.target_type === 'restriction') invalid('target_type', '当前未启用限制规则');
    return this.workflow.run(req, { activityIds: (tx) => appealActivity(tx, input, req.actor) }, 'self',
      (tx, _, actor) => createAppeal(tx, input, actor, req.receivedAt));
  }

  @Get('me/appeal-activities')
  @Header('Cache-Control', 'private, no-store')
  async activities(@Req() req: SessionRequest, @Query() query: QueryValues) {
    const scope = appealActivityScope(studentId(req.actor));
    const { activity_id, status = activity_id ? undefined : 'published', q, page, page_size } = query;
    if (activity_id !== undefined && !isUuid(activity_id)) invalid('activity_id', '活动编号无效');
    if (status !== undefined && status !== 'archived' && !publicActivityStatuses.includes(status)) invalid('status', '活动状态筛选值无效');
    if (q !== undefined && (typeof q !== 'string' || q.length > 100)) invalid('q', '搜索词过长或格式无效');
    const result = await activityPage(this.db, { ...scope, ...(status && { status }), ...(activity_id && { id: activity_id }) }, 'public', { q, page, page_size }, { range: undefined });
    return envelope({ ...result, items: result.items.map(({ id, title, activity_code }) => ({ id, title, activity_code })) });
  }

  @Get('me/appeals')
  mine(@Req() req: SessionRequest, @Query() query: QueryValues) {
    const student_id = studentId(req.actor);
    const { activity_id } = query;
    if (activity_id !== undefined && !isUuid(activity_id)) invalid('activity_id', '活动编号无效');
    return this.page(query, { student_id, activity_id }, true);
  }

  @Get('organizer/activities/:id/appeals')
  activity(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: QueryValues) {
    return this.page(query, { activity_id: id, target_type: { in: organizerFeedbackTypes } },
      false, { id, ...managedScope(req.actor) });
  }

  @Get('admin/appeals')
  queue(@Req() req: SessionRequest, @Query() query: QueryValues) {
    if (!staff(req.actor)) denied();
    return this.page(query, {}, false);
  }

  private page(query: QueryValues, scope: Prisma.HourAppealWhereInput, own: boolean, activity?: Prisma.ActivityWhereInput) {
    const page = pagination(query);
    const { status, appeal_id: id } = query;
    if (status !== undefined && !['pending', 'in_review', 'resolved', 'rejected'].includes(status)) invalid('status', '反馈状态无效');
    if (id !== undefined && !isUuid(id)) invalid('appeal_id', '反馈编号无效');
    return this.db.$transaction(async (tx) => {
      if (activity && !await tx.activity.findFirst({ where: activity, select: { id: true } })) invisible();
      const where = { ...scope, status, id };
      const rows = await tx.hourAppeal.findMany({
        where, include: appealInclude, orderBy: [{ created_at: 'desc' }, { id: 'asc' }], skip: page.skip, take: page.page_size,
      });
      return envelope({ items: await appealViews(tx, rows, own), page: page.page, page_size: page.page_size,
        total: await tx.hourAppeal.count({ where }) });
    }, { isolationLevel: 'RepeatableRead' });
  }

  @Get('admin/appeals/:id/resolution-candidates')
  @Header('Cache-Control', 'private, no-store')
  async candidates(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest, @Query() query: QueryValues) {
    if (!staff(req.actor)) denied();
    const { origin, action } = query;
    if (origin !== 'batch' && origin !== 'group') invalid('origin', '请选择时长批次或修复组');
    if (action !== 'add_missing_hours' && action !== 'correct_hours' && action !== 'void_hours' && action !== 'rekey_hours')
      invalid('action', '请选择时长结案方式');
    const { skip, page, page_size } = pagination(query);
    return this.db.$transaction(async tx => {
      const appeal = await tx.hourAppeal.findUnique({ where: { id } }) ?? invisible();
      const candidates = openAppealStates.includes(appeal.status) ? await resolutionSources(tx, appeal, action, origin) : [];
      candidates.sort((a, b) => (b.reviewed_at ?? '').localeCompare(a.reviewed_at ?? '') || a.id.localeCompare(b.id));
      return envelope({ page, page_size, total: candidates.length,
        items: candidates.slice(skip, skip + page_size).map(({ id, label, reviewed_at }) => ({ id, label, reviewed_at })) });
    }, { isolationLevel: 'RepeatableRead' });
  }

  @Post('admin/appeals/:id/decision') @HttpCode(200)
  async decide(@Param('id', ParseUUIDPipe) id: string, @Req() req: SessionRequest) {
    if (!staff(req.actor)) denied();
    const input = validate<AppealDecision>('appeal_decision', req.body);
    const appeal = await this.db.hourAppeal.findUnique({ where: { id }, select: { activity_id: true } }) ?? invisible();
    return this.workflow.runScopedActivity(req, appeal.activity_id, 'review', (tx, actor) =>
      decideAppeal(tx, id, { ...input,
        correction_group_id: input.correction_group_id?.toLowerCase(),
        correction_batch_id: input.correction_batch_id?.toLowerCase(),
      }, actor));
  }
}
