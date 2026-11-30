import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ActivityInput } from '@hongyan/contracts/types';
import type { Notice, NotificationEvent } from '../generated/prisma/client.js';
import { type Tx, Database } from '../database.js';
import { acceptedRegistration, currentGatheringSource, gatheringReceipts } from './receipts.js';
import { changeNoticeBody } from './notice.js';
import { hourNoticeKind, hourPublication } from '../hours/events.js';

// 失败后按分钟退避：第 1–5 次失败分别等待 1/2/5/15/30 分钟，第 6 次失败转为人工处理。
const retryDelaysMinutes = [1, 2, 5, 15, 30];

type Publication = {
  title: string;
  body: string;
  recipients: string[];
  published_by: string | null;
  source_revision: number | null;
  requires_ack?: boolean;
  base_revision?: number;
};

// 认领版本已被别的消费者推进：说明这条事件已经有人在处理，放弃本次投递，不记失败。
class StaleClaim extends Error {}
class DeliveryError extends Error {}

function dueAt(now: Date) {
  return {
    status: { in: ['pending', 'running'] },
    OR: [{ next_retry_at: null }, { next_retry_at: { lte: now } }],
  };
}

type DeliveryActivity = { published_revision: number | null; status: string };

const resultTexts = {
  accepted: '已被录取',
  waitlisted: '进入候补',
  rejected: '未被录取',
};

@Injectable()
export class NoticeWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NoticeWorker.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private continuation?: NodeJS.Immediate;
  private stopped = false;
  private abandoned = false;
  private lastQueueError = -Infinity;

  constructor(private db: Database) {}

  onModuleInit() {
    if (process.env.NOTICE_WORKER === 'off') return;
    this.timer = setInterval(() => this.wake(), 5000);
    this.timer.unref();
  }

  private wake() {
    void this.drain().catch(error => {
      if (Date.now() - this.lastQueueError >= 60000) {
        this.logger.error(`通知队列本轮取数失败 ${errorText(error)}`);
        this.lastQueueError = Date.now();
      }
    });
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.continuation) clearImmediate(this.continuation);
    if (!this.active) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.active, new Promise<void>(resolve => {
        timer = setTimeout(() => {
          this.abandoned = true;
          this.logger.warn('通知停机排空超过 5 秒，未完成的认领由租约恢复');
          resolve();
        }, 5000);
      })]);
    } finally { clearTimeout(timer); }
  }

  drain(now?: Date): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.active ??= this.processDue(now).finally(() => { this.active = undefined; });
  }

  private async processDue(now?: Date) {
    const start = performance.now();
    for (let batch = 0; batch < 5; batch++) {
      const due = await this.db.notificationEvent.findMany({
        where: dueAt(now ?? new Date()),
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        select: { id: true },
        take: 50,
      });
      let failed = false;
      for (const { id } of due) {
        if (this.stopped) return;
        try { await this.attempt(id, now ?? new Date()); }
        catch (error) {
          failed = true;
          this.logger.error(`通知事件处理异常 event=${id} ${errorText(error)}`);
        }
      }
      if (failed || due.length < 50 || this.stopped) return;
      if (performance.now() - start >= 250) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    // Take another bounded turn promptly only when the timer-driven consumer observed a backlog.
    if (this.timer && !this.stopped) this.continuation = setImmediate(() => this.wake());
  }

  private async attempt(id: string, now: Date) {
    // 租约到期可重新认领，完成与失败回写均按本次返回的版本匹配。
    const [event] = await this.db.notificationEvent.updateManyAndReturn({
      where: { id, ...dueAt(now) },
      data: {
        status: 'running',
        attempt_count: { increment: 1 },
        version: { increment: 1 },
        next_retry_at: new Date(now.getTime() + 60_000),
      },
    });
    if (!event || this.abandoned) return;
    try {
      await this.deliver(event, now);
    } catch (error) {
      if (this.abandoned) return;
      if (error instanceof StaleClaim) {
        this.logger.warn(`通知事件已被其他消费者接管 event=${id} version=${event.version}`);
        return;
      }
      this.logger.warn(
        `通知投递失败 event=${id} attempt=${event.attempt_count} ${errorText(error)}`,
      );
      await this.fail(event, error, now);
    }
  }

  protected async deliver(event: NotificationEvent, now: Date) {
    if (this.abandoned) throw new StaleClaim();
    const { activity_id } = event;
    if (!activity_id) throw new DeliveryError('通知事件缺少活动标识');
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      // 审批与投递共用活动锁，版本号和当前通知随回执一起提交。
      const [activity] = await tx.$queryRaw<DeliveryActivity[]>`
        SELECT published_revision, status FROM activity WHERE id = ${activity_id}::uuid FOR UPDATE`;
      const existing = await tx.notice.findUnique({
        where: { source_event_id: event.id },
        select: { id: true },
      });
      let status = 'delivered';
      if (!existing) {
        status = activity
          ? await this.publish(tx, event, activity_id, activity, now)
          : 'superseded';
      }
      if (this.abandoned) throw new StaleClaim();
      const done = await tx.notificationEvent.updateMany({
        where: { id: event.id, version: event.version, status: 'running' },
        data: {
          status,
          next_retry_at: null,
          last_error: null,
          version: { increment: 1 },
          ...(status === 'delivered' && { delivered_at: now }),
        },
      });
      if (!done.count || this.abandoned) throw new StaleClaim();
    });
  }

  private async publish(
    tx: Tx,
    event: NotificationEvent,
    activity_id: string,
    activity: DeliveryActivity,
    now: Date,
  ) {
    if (event.event_type === 'gathering_supplement') {
      if (activity.status !== 'published') return 'superseded';
      const payload = event.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          typeof payload.source_notice_id !== 'string' || typeof payload.student_id !== 'string' ||
          typeof payload.registration_version !== 'number' || !Number.isSafeInteger(payload.registration_version) ||
          payload.registration_version < 1) throw new DeliveryError('集合通知补发缺少有效来源或报名版本');
      const source = await tx.notice.findFirst({
        where: { id: payload.source_notice_id, activity_id, ...currentGatheringSource },
        select: { id: true, title: true, body: true, requires_ack: true, information_version: true, published_by: true },
      });
      if (!source) return 'superseded';
      const registration = await tx.registration.findFirst({
        where: { id: event.resource_id, activity_id, student_id: payload.student_id, ...acceptedRegistration, version: payload.registration_version },
        select: { id: true },
      });
      if (!registration) return 'superseded';
      const delivered = await tx.noticeReceipt.findFirst({
        where: {
          student_id: payload.student_id, follow_up_closed: false, ...gatheringReceipts(activity_id, source.id),
        },
        select: { student_id: true },
      });
      if (delivered) return 'superseded';
      await tx.notice.create({ data: {
        activity_id, title: source.title, body: source.body, notice_kind: 'gathering',
        requires_ack: source.requires_ack, information_version: source.information_version,
        source_notice_id: source.id, source_event_id: event.id, published_at: now, published_by: source.published_by,
        receipts: { create: { student_id: payload.student_id } },
      } });
      return 'delivered';
    }
    const change = event.event_type === 'activity_changed';
    const hour = hourNoticeKind(event.event_type);
    const terminal = event.event_type === 'activity_cancelled' ? 'cancelled'
      : event.event_type === 'activity_completed' ? 'completed' : null;
    const notice_kind = hour ?? (terminal === 'cancelled' ? 'cancellation' : change ? 'change' : 'result');
    const previous = await tx.notice.findFirst({
      where: { activity_id, notice_kind, source_notice_id: null },
      orderBy: { information_version: 'desc' },
      select: { id: true, is_current: true, information_version: true, source_revision: true, base_revision: true },
    });
    const published = activity.published_revision;
    let publication: Publication | null;
    if (terminal) {
      if (activity.status !== terminal) return 'superseded';
      publication = terminalPublication(event, activity_id, published, terminal);
    } else if (published === null) return 'superseded';
    else if (hour) {
      publication = await hourPublication(tx, event, published);
      if (!publication) throw new DeliveryError('时长通知缺少正文或接收人');
    } else if (change) publication = await changePublication(tx, event, activity_id, published, previous);
    else if (['registration_decided', 'request_decided'].includes(event.event_type))
      publication = await resultPublication(tx, event, activity_id, published, activity.status);
    else throw new DeliveryError('未知的通知事件类型');
    if (!publication) return 'superseded';

    if (change && previous?.is_current) {
      await tx.notice.update({
        where: { id: previous.id },
        data: { is_current: false, version: { increment: 1 } },
      });
    }
    const { recipients, ...content } = publication;
    if (recipients.length) {
      await tx.notice.create({
        data: {
          ...content,
          activity_id,
          notice_kind,
          ...(hour && { requires_ack: false }),
          source_event_id: event.id,
          published_at: now,
          information_version: (previous?.information_version ?? 0) + 1,
          ...(change && previous && { supersedes_id: previous.id }),
          receipts: { createMany: { data: recipients.map((student_id) => ({ student_id })) } },
        },
      });
    }
    return 'delivered';
  }

  private async fail(event: NotificationEvent, error: unknown, now: Date) {
    const attempt = event.attempt_count;
    const message =
      error instanceof DeliveryError ? error.message : '投递失败，请按事件 ID 查阅服务日志';
    const delay = retryDelaysMinutes[attempt - 1];
    // 回写也要带认领版本：租约过期后事件可能已被别的消费者投递成功，
    // 旧消费者再按 id 盲写会把 delivered 改回 pending，凭空多出一条通知。
    const written = await this.db.notificationEvent.updateMany({
      where: { id: event.id, version: event.version, status: 'running' },
      data: {
        status: delay ? 'pending' : 'failed',
        last_error: message,
        next_retry_at: delay ? new Date(now.getTime() + delay * 60_000) : null,
        version: { increment: 1 },
      },
    });
    if (written.count === 0)
      this.logger.warn(`通知事件已被接管，放弃失败回写 event=${event.id} version=${event.version}`);
  }
}

function terminalPublication(
  event: NotificationEvent, activity_id: string, revision: number | null, terminal: 'completed' | 'cancelled',
): Publication {
  const payload = event.payload;
  if (event.resource_id !== activity_id || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.activity_title !== 'string' || !payload.activity_title.trim() ||
      !Array.isArray(payload.recipient_student_ids) ||
      !payload.recipient_student_ids.every((id): id is string => typeof id === 'string' && !!id.trim()) ||
      (payload.actor_id != null && typeof payload.actor_id !== 'string'))
    throw new DeliveryError('活动收尾事件缺少有效活动或接收人快照');
  const title = payload.activity_title;
  const cancelled = terminal === 'cancelled';
  return {
    title: title + (cancelled ? '已取消' : '已结束'),
    body: cancelled ? `「${title}」已取消，请勿按原安排前往。请确认收到`
      : `「${title}」已结束，活动结束时尚未处理的报名不再办理。可在「我的报名」查看原报名记录`,
    recipients: [...new Set(payload.recipient_student_ids.map(id => id.toLowerCase()))],
    requires_ack: cancelled,
    published_by: payload.actor_id ?? null,
    source_revision: revision,
  };
}

async function changePublication(
  tx: Tx,
  event: NotificationEvent,
  activity_id: string,
  published: number,
  previous: Pick<Notice, 'id' | 'is_current' | 'source_revision' | 'base_revision'> | null,
): Promise<Publication | null> {
  const revision = event.source_revision;
  if (revision === null) throw new DeliveryError('变更通知缺少审核来源');
  const newer = await tx.notificationEvent.findFirst({
    where: {
      activity_id,
      event_type: 'activity_changed',
      source_revision: { gt: revision, lte: published },
    },
    select: { id: true },
  });
  // 较新的事件负责合并仍有效的字段。旧事件迟到时不替换已送达的通知或重置确认。
  if (revision > published || newer || (previous?.source_revision ?? 0) >= revision) return null;
  const review = await tx.activityReview.findUniqueOrThrow({ where: { id: event.resource_id } });
  if (review.previous_revision === null) throw new DeliveryError('变更审核缺少前一公开版本');
  const audience = await tx.activityChangeEvent.findMany({
    where: { review_id: review.id },
    select: { student_id: true },
  });
  const recipients = audience.map((row) => row.student_id);
  let base = review.previous_revision;
  if (recipients.length) {
    const current = previous?.is_current ? previous : null;
    if (
      current?.base_revision != null &&
      (await tx.noticeReceipt.findFirst({
        where: { notice_id: current.id, student_id: { in: recipients }, acknowledged_at: null },
        select: { notice_id: true },
      }))
    ) {
      base = current.base_revision;
    } else {
      // 从本批接收人最早尚未送达的变更开始。审批时冻结的名单保存在 activity_change_event。
      const first = await tx.activityChangeEvent.findFirst({
        where: {
          activity_id,
          student_id: { in: recipients },
          revision: { gt: previous?.source_revision ?? 0, lt: revision },
        },
        orderBy: { revision: 'asc' },
        select: { review_id: true },
      });
      if (first) {
        const start = await tx.activityReview.findUniqueOrThrow({ where: { id: first.review_id } });
        base = start.previous_revision ?? base;
      }
    }
  }
  const versions = await tx.activityRevision.findMany({
    where: { activity_id, revision_state: 'approved', revision: { gte: base, lte: revision } },
    orderBy: { revision: 'asc' },
    select: { revision: true, content: true },
  });
  if (versions[0]?.revision !== base || versions.at(-1)?.revision !== revision)
    throw new DeliveryError('缺少已批准的活动修订快照');
  const contents = versions.map((row) => row.content as unknown as ActivityInput);
  return {
    title: `${contents[contents.length - 1].title}安排有调整`,
    body: changeNoticeBody(contents),
    recipients,
    published_by: review.reviewed_by,
    base_revision: base,
    source_revision: revision,
  };
}

const requestResults = { approved: '已批准', rejected: '已驳回', cancelled: '因活动取消或结束已取消' };

async function resultPublication(
  tx: Tx, event: NotificationEvent, activity_id: string, published: number, activityStatus: string,
): Promise<Publication | null> {
  const p = event.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.student_id !== 'string' ||
      !p.student_id || typeof p.status !== 'string' ||
      (p.actor_id != null && typeof p.actor_id !== 'string') ||
      (p.decision_reason != null && typeof p.decision_reason !== 'string'))
    throw new DeliveryError('结果通知缺少有效接收人或决定信息');
  const revision = await tx.activityRevision.findUniqueOrThrow({
    where: { activity_id_revision: { activity_id, revision: published } }, select: { content: true },
  });
  const { title: activityTitle } = revision.content as unknown as ActivityInput;
  const base = { recipients: [p.student_id], published_by: p.actor_id ?? null, source_revision: published };
  if (event.event_type === 'request_decided') {
    if ((p.kind !== 'exit' && p.kind !== 'restoration') || !Object.hasOwn(requestResults, p.status))
      throw new DeliveryError('申请通知的类型或决定状态无效');
    const kind = p.kind === 'exit' ? '退出' : '恢复';
    const request = await tx.exitRequest.findUnique({ where: { id: event.resource_id },
      select: { registration: { select: { item_label: true } } } });
    const label = request?.registration.item_label;
    return { ...base, title: activityTitle + kind + '申请结果',
      body: (label ? label + ' · ' : '') + kind + '申请' + requestResults[p.status as keyof typeof requestResults] +
        (p.decision_reason ? '。说明：' + p.decision_reason : '') };
  }
  if (!Object.hasOwn(resultTexts, p.status) || typeof p.registration_version !== 'number' ||
      !Number.isSafeInteger(p.registration_version) || p.registration_version < 1)
    throw new DeliveryError('报名通知的决定状态或版本无效');
  const current = await tx.registration.findFirst({ where: {
    id: event.resource_id, activity_id, student_id: p.student_id, version: p.registration_version, status: p.status,
  }, select: { item_label: true } });
  if (!current) return null;
  const result = resultTexts[p.status as keyof typeof resultTexts];
  const subject = current.item_label ? activityTitle + ' · ' + current.item_label : activityTitle;
  let body: string;
  if (activityStatus === 'cancelled' || activityStatus === 'completed') {
    const state = activityStatus === 'cancelled' ? '已取消' : '已结束';
    body = `「${subject}」当时的报名结果：你${result}。活动${state}，请确认收到报名结果`;
  } else if (p.status === 'accepted') {
    body = `恭喜，你${result}：「${subject}」。请确认收到，并按时参加活动`;
  } else {
    body = `「${subject}」的报名结果：你${result}。请在活动详情页查看后续安排`;
  }
  return { ...base, title: activityTitle + '报名结果', body: p.decision_reason ? body + '\n说明：' + p.decision_reason : body };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
