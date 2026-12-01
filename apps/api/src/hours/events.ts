import { json, type Tx } from '../database.js';
import { validRoleAt } from '../auth/account-access.js';
import type { NotificationEvent, Prisma } from '../generated/prisma/client.js';

export const organizerFeedbackTypes = ['hours', 'missing_hours'];

export function feedbackOrganizer(activity_id: string, now: Date, appealId?: string): Prisma.AccountWhereInput {
  return { active: true, roles: { some: { role: 'organizer', ...validRoleAt(now) } },
    members: { some: { activity_id, ...(appealId !== undefined && {
      activity: { hour_appeals: { some: { id: appealId, target_type: { in: organizerFeedbackTypes } } } },
    }) } } };
}

type HourEventType = 'hours_result' | 'appeal_result' | 'hours_feedback';
type Recipient = { student_id: string; activity_id: string; revision?: number };

export async function enqueueHourNotices(
  tx: Tx, event_type: HourEventType, resource_id: string, actor_id: string,
  notices: (Recipient & { title: string; body: string })[],
  resourceVersion?: number,
) {
  if (!notices.length) return;
  await tx.notificationEvent.createMany({
    data: notices.map(({ activity_id, revision, ...payload }) => ({
      event_type, resource_id, activity_id, source_revision: revision,
      event_key: [event_type, resource_id, activity_id, payload.student_id,
        ...(resourceVersion !== undefined ? [resourceVersion] : [])].join(':'),
      payload: json({ ...payload, actor_id }),
    })),
    skipDuplicates: true,
  });
}

export function hourNoticeKind(type: string) {
  if (type === 'hours_result' || type === 'appeal_result') return type;
  if (type === 'hours_feedback') return 'other';
}

export async function hourPublication(tx: Tx, event: NotificationEvent, published: number) {
  const payload = event.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.student_id !== 'string' || !payload.student_id ||
      typeof payload.actor_id !== 'string' || !payload.actor_id ||
      typeof payload.title !== 'string' || !payload.title.trim() ||
      typeof payload.body !== 'string' || !payload.body.trim()) return null;
  const allowed = event.event_type !== 'hours_feedback' || !!await tx.student.findFirst({
    where: { id: payload.student_id, account: feedbackOrganizer(event.activity_id!, new Date(), event.resource_id) },
    select: { id: true },
  });
  return {
    title: payload.title,
    body: payload.body,
    recipients: allowed ? [payload.student_id] : [],
    published_by: payload.actor_id,
    source_revision: event.source_revision ?? published,
  };
}
