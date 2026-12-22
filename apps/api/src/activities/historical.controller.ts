import { maxLength } from '@hongyan/contracts/fields';
import { Body, Controller, Get, Header, Post, Query, Req } from '@nestjs/common';
import type { SessionRequest } from '../auth/session.guard.js';
import { audit } from '../audit.js';
import { Database } from '../database.js';
import { denied, envelope, invalid } from '../http.js';
import { validate } from '../validation.js';
import { Workflow } from '../workflow.js';
import { createActivity } from './lifecycle.js';
import { validateSchedule } from './schedule.js';
import { staff, eligibleOrganizer } from '../auth/account-access.js';

@Controller('admin/historical-activities')
export class HistoricalActivityController {
  constructor(private db: Database, private workflow: Workflow) {}

  @Get('owner-candidates')
  @Header('Cache-Control', 'no-store')
  async candidates(@Req() req: SessionRequest, @Query('username') username: string) {
    if (!staff(req.actor)) denied();
    if (typeof username !== 'string' || !username.trim() || username.length > maxLength.login_request.username)
      invalid('username', '请输入完整登录账号，最多 ' + maxLength.login_request.username + ' 字');
    const account = await this.db.account.findFirst({
      where: { username: username.trim(), ...eligibleOrganizer(new Date()) },
      select: { id: true, display_name: true, student: { select: { student_no: true } } },
    });
    return envelope({ items: account ? [{
      account_id: account.id, display_name: account.display_name, ...(account.student ?? {}),
    }] : [] });
  }

  @Post() create(@Req() req: SessionRequest, @Body() body: unknown) {
    return this.workflow.run(req, null, 'review', async (tx, _row, actor, reauthorize) => {
      const input = validate('historical_activity_input', body);
      const title = input.title.trim(), location = input.location.trim(), description = input.source_description.trim();
      if (!title) invalid('title', '请填写活动名称');
      if (!location) invalid('location', '请填写服务地点');
      if (!description) invalid('source_description', '请填写来源说明');
      const { owner_account_id, starts_at, ends_at } = input;
      const schedule = { schedule_type: 'continuous' as const, starts_at, ends_at };
      validateSchedule(schedule);
      if (Date.parse(ends_at) > Date.now()) invalid('ends_at', '历史服务结束时刻不能晚于当前时间');
      await tx.$queryRaw`SELECT id FROM account WHERE id IN (${actor.account_id}::uuid, ${owner_account_id}::uuid) ORDER BY id FOR SHARE`;
      await reauthorize();
      if (!await tx.account.count({ where: { id: owner_account_id, ...eligibleOrganizer(new Date()) } }))
        invalid('owner_account_id', '请选择具有有效负责人资格的账号');

      const activity = await createActivity(tx, { title, location, description, schedule, capacity: 0 },
        actor.account_id, owner_account_id, 'archived');
      await audit(tx, {
        actor_id: actor.account_id, action: 'create_historical_activity', resource_type: 'activity',
        resource_id: activity.id, reason: description,
        after: { status: activity.status, activity_code: activity.activity_code, version: activity.version,
          published_revision: activity.published_revision, title, location, schedule, owner_account_id },
      });
      return activity;
    });
  }
}
