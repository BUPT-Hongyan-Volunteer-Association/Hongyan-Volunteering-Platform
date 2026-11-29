import { lastServiceEnd } from '@hongyan/contracts/activity';
import type { ActivityInput, ReasonAction, VersionAction } from '@hongyan/contracts/types';
import { audit } from '../audit.js';
import { json, type Tx } from '../database.js';
import { BusinessError, checkVersion, invalid, wrongState } from '../http.js';
import { validate } from '../validation.js';
import type { parseGroupImage } from './group-image.js';
import { includeView, project, publishedRevision, workingRevision, type LoadedActivity } from './read.js';

export async function createActivity(tx: Tx, content: ActivityInput, actorId: string, ownerId: string,
  status: 'draft' | 'archived', image?: ReturnType<typeof parseGroupImage>) {
  const now = new Date();
  const [seq] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('activity_code_seq') AS n`;
  const year = now.toLocaleDateString('en', { year: 'numeric', timeZone: 'Asia/Shanghai' });
  const archived = status === 'archived';
  const row = await tx.activity.create({
    data: {
      activity_code: 'P' + year + '-' + seq.n,
      status, working_revision: 1, published_revision: archived ? 1 : null,
      members: { create: { account_id: ownerId, member_role: 'owner' } },
      revisions: { create: {
        revision: 1, revision_state: archived ? 'approved' : 'draft',
        approved_at: archived ? now : null, content: json(content), created_by: actorId,
      } },
      ...(image && { group_images: { create: image } }),
    },
    include: includeView,
  });
  return project(row, 'working', now)!;
}

export async function closeActivity(tx: Tx, row: LoadedActivity, actorId: string,
  status: 'cancelled' | 'completed', body: unknown) {
  const cancel = status === 'cancelled';
  const action = cancel ? validate<ReasonAction>('reason_action', body) : validate<VersionAction>('version_action', body);
  checkVersion(row.version, action.expected_version);
  const reason = 'reason' in action ? (action as ReasonAction).reason.trim() : '活动已结束';
  if (!reason) invalid('reason', '请填写取消原因');
  if (cancel ? !['draft', 'pending_review', 'published'].includes(row.status) : row.status !== 'published')
    wrongState();

  const now = new Date();
  const working = workingRevision(row)!;
  const published = publishedRevision(row);
  const revision = published ?? working;
  const content = revision.content as unknown as ActivityInput;
  const end = lastServiceEnd(content.schedule);
  if (!cancel && (end === undefined || now.getTime() < end))
    throw new BusinessError(409, 'invalid_state', '最后服务时段结束后才能标记结束');
  if (cancel && end !== undefined && now.getTime() >= end)
    throw new BusinessError(409, 'invalid_state', '最后服务时段已结束，无法取消活动');

  const pending = row.reviews.find(r => r.status === 'pending');
  if (pending) await tx.activityReview.update({
    where: { id: pending.id },
    data: { status: 'cancelled', reviewed_by: actorId, reviewed_at: now, reason, version: { increment: 1 } },
    select: { id: true },
  });
  const closeWorking = working.revision_state === 'draft' || working.revision_state === 'pending_review';
  if (closeWorking) await tx.activityRevision.update({
    where: { activity_id_revision: { activity_id: row.id, revision: working.revision } },
    data: { revision_state: 'cancelled' }, select: { revision: true },
  });
  // activity_close_recruitment 同时收尾待处理退出与恢复申请，各自保留申请处理事件。
  const updated = await tx.activity.update({
    where: { id: row.id }, data: { status, version: { increment: 1 } }, select: { version: true, status: true },
  });
  const recipients = await tx.registration.groupBy({
    by: ['student_id'], where: { activity_id: row.id, ...(!cancel && { status: 'submitted' }) },
    orderBy: { student_id: 'asc' },
  });
  const event_type = cancel ? 'activity_cancelled' : 'activity_completed';
  await tx.notificationEvent.create({ data: {
    event_type, event_key: event_type + ':' + row.id, resource_id: row.id, activity_id: row.id,
    source_revision: revision.revision,
    payload: { actor_id: actorId, activity_title: content.title, recipient_student_ids: recipients.map(r => r.student_id) },
  } });
  await audit(tx, {
    actor_id: actorId, action: cancel ? 'cancel_activity' : 'complete_activity',
    resource_type: 'activity', resource_id: row.id, reason,
    before: { status: row.status, version: row.version, working_revision: row.working_revision, published_revision: row.published_revision },
    after: { status, version: updated.version, cancelled_review_id: pending?.id },
  });
  await tx.$queryRaw`SELECT pg_notify('registration_changed', ${row.id})::text`;
  // 终态展示获批快照，首次送审或草稿取消时展示刚关闭的工作快照。
  const snapshot = published ?? (closeWorking ? { ...working, revision_state: 'cancelled' } : working);
  return project({ ...row, ...updated, revisions: [snapshot], reviews: [] }, 'working', now);
}
