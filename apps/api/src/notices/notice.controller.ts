import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type {
  NoticePage,
  Notice,
  NoticeInput,
  NotificationEventPage,
  ReasonAction,
  ReceiptPage,
} from '@hongyan/contracts/types';
import type { Prisma } from '../generated/prisma/client.js';
import { Database, type Tx } from '../database.js';
import { publicActivityStatuses } from '../activities/filters.js';
import { approvedOrigin, approvedTitles, ledgerSource } from '../hours/read-ledger.js';
import { audit } from '../audit.js';
import { BusinessError, denied, envelope, invalid, isUuid, invisible, checkVersion, wrongState } from '../http.js';
import { managedScope, pagination, staff } from '../activities/read.js';
import { validate } from '../validation.js';
import { Workflow } from '../workflow.js';
import { hasAcceptedRegistration } from '../registrations/registration.js';
import { studentId, type SessionRequest } from '../auth/session.guard.js';
import { eventFields, eventView, noticeView, receiptListQuery, receiptView } from './notice.js';
import {
  acceptedRegistration, acceptsConfirmation, activeRegistration, currentGatheringSource, receiptStatus, receiptWhere, studentFollowUp,
} from './receipts.js';

const noticeKinds = [
  'result',
  'gathering',
  'change',
  'cancellation',
  'hours_result',
  'appeal_result',
  'other',
];
const snapshot = { isolationLevel: 'RepeatableRead' } as const;
type Filters = Record<string, string>;

function uuid(q: Filters, field: string) {
  if (q[field] !== undefined && !isUuid(q[field])) invalid(field, '标识格式错误');
  return q[field];
}

function flag(q: Filters, field: string) {
  const value = q[field];
  if (value !== undefined && value !== 'true' && value !== 'false')
    invalid(field, '只能是 true 或 false');
  return value === 'true';
}

async function studentNoticeLinks(tx: Tx, student_id: string, notice: { activity_id: string; source_event_id: string | null; notice_kind: string }) {
  const { activity_id } = notice;
  const activity = await tx.activity.findUniqueOrThrow({ where: { id: activity_id }, select: { status: true, published_revision: true } });
  const links: Pick<Notice, 'activity_scope' | 'result_targets'> = {};
  if (activity.published_revision !== null) {
    if (publicActivityStatuses.includes(activity.status)) links.activity_scope = 'public';
    else if (activity.status === 'archived' && await hasAcceptedRegistration(tx, activity_id, student_id)) links.activity_scope = 'mine';
  }
  if (!notice.source_event_id || !['hours_result', 'appeal_result'].includes(notice.notice_kind)) return links;
  const event = await tx.notificationEvent.findFirst({
    where: { id: notice.source_event_id, activity_id, event_type: notice.notice_kind }, select: { resource_id: true },
  });
  if (!event) return links;
  const id = event.resource_id;
  const targets: NonNullable<Notice['result_targets']> = [];
  if (notice.notice_kind === 'appeal_result') {
    if (await tx.hourAppeal.findFirst({ where: { id, student_id, activity_id }, select: { id: true } }))
      targets.push({ kind: 'appeal', id });
  } else {
    const records = await tx.hourRecord.findFirst({
      where: { student_id, activity_id, ...approvedOrigin, AND: ledgerSource(id) }, select: { id: true },
    });
    if (records) targets.push({ kind: 'hours', id });
    const incident = await tx.incident.findFirst({
      where: { student_id, activity_id, status: { in: ['confirmed', 'revoked'] }, OR: [{ id }, { source_batch_id: id }] },
      select: { id: true },
    });
    if (incident) targets.push({ kind: incident.id === id ? 'incident' : 'incident_batch', id });
  }
  links.result_targets = targets;
  return links;
}

@Controller()
export class NoticeController {
  constructor(
    private db: Database,
    private workflow: Workflow,
  ) {}

  @Get('me/notices')
  @Header('Cache-Control', 'private, no-store')
  async mine(@Req() req: SessionRequest, @Query() q: Filters) {
    const student_id = studentId(req.actor);
    const { page, page_size, skip } = pagination(q);
    const pending = flag(q, 'unacknowledged_only');
    if (q.notice_kind && !noticeKinds.includes(q.notice_kind))
      invalid('notice_kind', '通知类别无效');
    const unread = flag(q, 'unread_only');
    const withCounts = flag(q, 'with_counts');
    const countsOnly = flag(q, 'counts_only');
    if (q.q !== undefined && (typeof q.q !== 'string' || q.q.length > 100))
      invalid('q', '搜索词最多 100 个字符');
    const text = q.q?.trim().replace(/[\\%_]/g, '\\$&');
    const scope: Prisma.NoticeReceiptWhereInput = {
      student_id,
      notice: {
        id: uuid(q, 'notice_id'),
        activity_id: uuid(q, 'activity_id'),
        notice_kind: q.notice_kind,
        ...(text && {
          OR: [
            { title: { contains: text, mode: 'insensitive' } },
            { body: { contains: text, mode: 'insensitive' } },
          ],
        }),
      },
    };
    const pendingScope = { ...scope, AND: studentFollowUp(student_id) };
    const where = { ...(pending ? pendingScope : scope), ...(unread && { read_at: null }) };
    return this.db.$transaction(async (tx) => {
      const rows = countsOnly ? [] : await tx.noticeReceipt.findMany({
        where,
        include: { notice: true },
        skip,
        take: page_size,
        orderBy: [{ notice: { published_at: 'desc' } }, { notice_id: 'asc' }],
      });
      let counts: NoticePage['inbox_counts'], total: number;
      if (withCounts) {
        const _count = { _all: true, read_at: true } as const;
        const { _count: all } = await tx.noticeReceipt.aggregate({ where: scope, _count });
        const { _count: due } = await tx.noticeReceipt.aggregate({ where: pendingScope, _count });
        const unreadCount = all._all - all.read_at;
        // 提醒数为全部未读加上已读待确认，每条回执只计一次。
        counts = { all: all._all, unread: unreadCount, pending: due._all, attention: unreadCount + due.read_at };
        const selected = pending ? due : all;
        total = unread ? selected._all - selected.read_at : selected._all;
      } else total = await tx.noticeReceipt.count({ where });
      const items = rows.map(r => noticeView(r.notice, r));
      if (q.notice_id && rows[0]) Object.assign(items[0], await studentNoticeLinks(tx, student_id, rows[0].notice));
      let filter_activity_title: string | undefined;
      if (!countsOnly && withCounts && q.activity_id) {
        const activity = await tx.activity.findFirst({
          where: { id: q.activity_id, notices: { some: { receipts: { some: { student_id } } } } },
          select: { id: true, activity_code: true, published_revision: true },
        });
        if (activity) {
          const title = await approvedTitles(tx, [{ activity_id: activity.id, revision: activity.published_revision }]);
          filter_activity_title = title(activity.id, activity.published_revision) ?? activity.activity_code;
        }
      }
      return envelope<NoticePage>({
        items, ...(filter_activity_title && { filter_activity_title }),
        page,
        page_size,
        total,
        ...(counts && { inbox_counts: counts }),
      });
    }, snapshot);
  }

  @Post('me/notices/:id/read')
  @HttpCode(200)
  read(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.markReceipt(req, id, false);
  }

  @Post('me/notices/:id/ack')
  @HttpCode(200)
  acknowledge(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.markReceipt(req, id, true);
  }

  private markReceipt(req: SessionRequest, notice_id: string, acknowledge: boolean) {
    const student_id = studentId(req.actor);
    return this.workflow.run(req, null, 'self', async (tx, _, _actor, reauthorize) => {
      // 共享锁将确认与通知替代排序。回执行锁保证两次确认保留同一个首次时间。
      await tx.$queryRaw`SELECT 1 FROM notice n JOIN notice_receipt r ON n.id = r.notice_id
        WHERE n.id = ${notice_id}::uuid AND r.student_id = ${student_id}::uuid FOR SHARE OF n FOR UPDATE OF r`;
      const actor = await reauthorize();
      const where = { notice_id_student_id: { notice_id, student_id } };
      const receipt = await tx.noticeReceipt.findUnique({ where, include: { notice: true } });
      if (!receipt) invisible();
      if (acknowledge ? receipt.acknowledged_at : receipt.read_at)
        return noticeView(receipt.notice, receipt);
      if (acknowledge) {
        if (receipt.follow_up_closed || !acceptsConfirmation(receipt.notice)) wrongState();
        if (receipt.notice.notice_kind === 'gathering' &&
            !await hasAcceptedRegistration(tx, receipt.notice.activity_id, student_id)) wrongState();
      }
      const now = new Date();
      const updated = await tx.noticeReceipt.update({
        where,
        data: { read_at: receipt.read_at ?? now, ...(acknowledge && { acknowledged_at: now }) },
      });
      await audit(tx, {
        actor_id: actor.account_id, action: acknowledge ? 'acknowledge' : 'read',
        resource_type: 'notice_receipt', resource_id: notice_id,
        after: {
          activity_id: receipt.notice.activity_id, student_id,
          read_at: updated.read_at?.toISOString(), acknowledged_at: updated.acknowledged_at?.toISOString(),
        },
      });
      return noticeView(receipt.notice, updated);
    });
  }

  @Get('organizer/activities/:id/current-gathering-notice')
  @Header('Cache-Control', 'private, no-store')
  async currentGathering(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string) {
    const activity = await this.db.activity.findFirst({
      where: { id, ...managedScope(req.actor) },
      select: { notices: {
        where: currentGatheringSource,
        orderBy: { information_version: 'desc' }, take: 1,
      } },
    });
    if (!activity) invisible();
    const [source] = activity.notices;
    if (!source) throw new BusinessError(404, 'notice_not_found', '本活动尚无当前集合信息');
    return envelope(noticeView(source));
  }

  @Post('organizer/activities/:id/notices')
  publish(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) activity_id: string, @Body() body: unknown) {
    return this.workflow.runScopedActivity(req, activity_id, 'manage', async (tx, actor, reauthorize) => {
      const input = validate<NoticeInput>('notice_input', body);
      const title = input.title.trim(), content = input.body.trim();
      if (!title || !content) invalid(!title ? 'title' : 'body', '请填写通知标题和正文');
      const gathering = input.notice_kind === 'gathering';
      if (gathering) {
        const activity = await tx.activity.findUniqueOrThrow({ where: { id: activity_id }, select: { status: true } });
        if (activity.status !== 'published') wrongState();
        if (input.recipient_mode !== 'accepted') invalid('recipient_mode', '集合信息接收人为已录取人员');
      } else if (input.supersedes_id) {
        invalid('supersedes_id', '普通通知不能替代集合信息');
      }
      const requested = (input.recipient_student_ids ?? []).map(id => id.toLowerCase());
      const selected = [...new Set(requested)];
      const named = input.recipient_mode === 'selected';
      if (named !== (selected.length > 0)) invalid('recipient_student_ids', '请核对接收范围与指定人员');
      const recipients = await tx.registration.groupBy({
        by: ['student_id'],
        where: {
          activity_id,
          ...(input.recipient_mode === 'accepted' ? acceptedRegistration : activeRegistration),
          ...(named && { student_id: { in: selected } }),
        },
      });
      if (named && recipients.length !== selected.length) {
        const eligible = new Set(recipients.map(row => row.student_id));
        const removed = selected.filter(id => !eligible.has(id));
        const students = await tx.student.findMany({
          where: { id: { in: removed }, registrations: { some: { activity_id } } },
          select: { id: true, student_no: true },
        });
        const numbers = new Map(students.map(row => [row.id, row.student_no]));
        const details = requested.flatMap((id, i) => eligible.has(id) ? [] : [{
          field: 'recipient_student_ids', row: i + 1, code: 'ineligible_recipient',
          message: numbers.get(id) ?? ('所选名单第 ' + (i + 1) + ' 人'),
        }]);
        throw new BusinessError(422, 'validation_error', '以下人员已不在有效报名名单：' +
          details.map(detail => detail.message).join('、'), details);
      }
      if (!gathering && !recipients.length) invalid('recipient_mode', '当前范围没有接收人，请调整范围');
      const previous = await tx.notice.findFirst({
        where: { activity_id, notice_kind: input.notice_kind, source_notice_id: null },
        orderBy: { information_version: 'desc' },
        select: { id: true, information_version: true, is_current: true },
      });
      const current = gathering && previous?.is_current ? previous : undefined;
      if (gathering && current?.id !== input.supersedes_id?.toLowerCase())
        throw new BusinessError(409, 'version_conflict', '当前集合信息已变化，请刷新后复核');
      if (current) {
        // retire_gathering 同时将此源已送达的补发标为历史。
        await tx.notice.update({
          where: { id: current.id }, data: { is_current: false, version: { increment: 1 } },
        });
        // 换版可能等待学生确认释放共享锁。期间失权时一并回滚旧版及补发回执。
        await reauthorize();
      }
      const notice = await tx.notice.create({
        data: {
          activity_id, title, body: content, notice_kind: input.notice_kind, requires_ack: input.requires_ack,
          published_by: actor.account_id, information_version: (previous?.information_version ?? 0) + 1,
          supersedes_id: current?.id,
          ...(recipients.length > 0 && { receipts: { createMany: { data: recipients } } }),
        },
      });
      await audit(tx, {
        actor_id: actor.account_id, action: current ? 'supersede' : 'publish',
        resource_type: 'notice', resource_id: notice.id,
        ...(current && { before: { source_notice_id: current.id, information_version: current.information_version } }),
        after: {
          activity_id, notice_kind: notice.notice_kind, information_version: notice.information_version,
          requires_ack: notice.requires_ack, recipient_mode: input.recipient_mode, recipient_count: recipients.length,
        },
      });
      return { ...noticeView(notice), recipient_count: recipients.length };
    });
  }

  @Get('organizer/activities/:id/notices')
  @Header('Cache-Control', 'private, no-store')
  async sent(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: Filters,
  ) {
    const scope = managedScope(req.actor);
    const { page, page_size, skip } = pagination(q);
    const where = { activity_id: id, id: uuid(q, 'notice_id') };
    return this.db.$transaction(async (tx) => {
      if (!(await tx.activity.findFirst({ where: { id, ...scope }, select: { id: true } })))
        invisible();
      const rows = await tx.notice.findMany({
        where,
        include: { _count: { select: { receipts: true } } },
        orderBy: [{ published_at: 'desc' }, { id: 'asc' }],
        skip,
        take: page_size,
      });
      return envelope<NoticePage>({
        items: rows.map((r) => ({ ...noticeView(r), recipient_count: r._count.receipts })),
        total: await tx.notice.count({ where }),
        page,
        page_size,
      });
    }, snapshot);
  }

  @Get('organizer/notices/:id/receipts')
  @Header('Cache-Control', 'private, no-store')
  async receipts(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: Filters,
  ) {
    const scope = managedScope(req.actor);
    const { page, page_size, skip } = pagination(q);
    const countsOnly = flag(q, 'counts_only');
    const filters = { status: receiptStatus(q.status), follow_up_only: flag(q, 'follow_up_only') };
    return this.db.$transaction(async (tx) => {
      const notice = await tx.notice.findFirst({
        where: { id, activity: scope },
        select: { id: true, activity_id: true, notice_kind: true, is_current: true, requires_ack: true },
      });
      if (!notice) invisible();
      const where = receiptWhere(notice, filters);
      if (!where) return envelope<ReceiptPage>({ items: [], total: 0, page, page_size });
      const rows = countsOnly ? [] : await tx.noticeReceipt.findMany({
        where,
        ...receiptListQuery,
        skip,
        take: page_size,
      });
      return envelope<ReceiptPage>({
        items: rows.map(receiptView),
        page,
        page_size,
        total: await tx.noticeReceipt.count({ where }),
      });
    }, snapshot);
  }

  @Get('admin/notification-events')
  async events(@Req() req: SessionRequest, @Query() q: Filters) {
    if (!staff(req.actor)) denied();
    const { page, page_size, skip } = pagination(q);
    if (q.status && !['pending', 'running', 'delivered', 'failed', 'superseded'].includes(q.status))
      invalid('status', '事件状态无效');
    const where = { id: uuid(q, 'id'), status: q.status, activity_id: uuid(q, 'activity_id') };
    const [rows, total] = await this.db.$transaction(
      [
        this.db.notificationEvent.findMany({
          where,
          select: eventFields,
          orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
          skip,
          take: page_size,
        }),
        this.db.notificationEvent.count({ where }),
      ],
      snapshot,
    );
    return envelope<NotificationEventPage>({ items: rows.map(eventView), page, page_size, total });
  }

  @Post('admin/notification-events/:id/retry')
  @HttpCode(202)
  retry(@Req() req: SessionRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.workflow.run(req, null, 'review', async (tx, _, _actor, reauthorize) => {
      const { expected_version, reason } = validate<ReasonAction>('reason_action', body);
      if (!reason.trim()) invalid('reason', '请填写重试原因');
      await tx.$queryRaw`SELECT 1 FROM notification_event WHERE id = ${id}::uuid FOR UPDATE`;
      const actor = await reauthorize();
      const event = await tx.notificationEvent.findUnique({
        where: { id }, select: { version: true, status: true, activity_id: true, attempt_count: true },
      });
      if (!event) invisible();
      checkVersion(event.version, expected_version);
      if (event.status !== 'failed') wrongState();
      const updated = await tx.notificationEvent.update({
        where: { id },
        select: eventFields,
        data: {
          status: 'pending',
          attempt_count: 0,
          next_retry_at: null,
          last_error: null,
          last_retry_reason: reason.trim(),
          version: { increment: 1 },
        },
      });
      await audit(tx, {
        actor_id: actor.account_id, action: 'retry', resource_type: 'notification_event', resource_id: id,
        reason: reason.trim(),
        before: { status: event.status, attempt_count: event.attempt_count, version: event.version },
        after: { activity_id: event.activity_id, status: updated.status, version: updated.version },
      });
      return eventView(updated);
    });
  }
}
