import { activityBounds, lastServiceEnd } from '@hongyan/contracts/activity';
import type { Activity as View, ActivityInput } from '@hongyan/contracts/types';
import type { Prisma } from '../generated/prisma/client.js';
import type { Actor } from '../auth/session.guard.js';
import { validRoleAt } from '../auth/account-access.js';
import { denied, invalid, invisible } from '../http.js';
import type { Tx } from '../database.js';

export const staff = (a: Actor) => a.roles.includes('reviewer') || a.roles.includes('tech_admin');
export const eligibleOrganizer = (now: Date): Prisma.AccountWhereInput => ({
  active: true, password_hash: { not: null }, roles: { some: { role: 'organizer', ...validRoleAt(now) } },
});
export function teamManagerScope(actor: Actor): Prisma.ActivityWhereInput {
  if (staff(actor)) return { deleted_at: null };
  if (!actor.roles.includes('organizer')) denied();
  return { deleted_at: null, members: { some: { account_id: actor.account_id, member_role: 'owner' } } };
}
export function managedScope(
  actor: Actor,
  scope = staff(actor) ? 'all' : 'managed',
): Prisma.ActivityWhereInput {
  if (scope === 'all') {
    if (!staff(actor)) denied();
    return { deleted_at: null };
  }
  if (scope !== 'managed') invalid('scope', '管理范围无效');
  if (!actor.roles.includes('organizer')) denied();
  return { deleted_at: null, members: { some: { account_id: actor.account_id } } };
}
export function workspaceScope(actor: Actor, scope?: string) {
  return managedScope(actor, scope ?? (actor.roles.includes('organizer') ? 'managed' : undefined));
}

export const includeView = {
  revisions: true,
  reviews: true,
  members: {
    where: { member_role: 'owner' },
    include: { account: { select: { display_name: true } } },
  },
} as const;
export type LoadedActivity = Prisma.ActivityGetPayload<{ include: typeof includeView }>;

/** 工作区只读当前版本。按审核 ID 访问时还要保留该次审核与它对照的获批快照。 */
export async function readWorkingActivity(tx: Tx, where: Prisma.ActivityWhereInput, reviewId?: string): Promise<LoadedActivity> {
  const activity = await tx.activity.findFirst({ where, include: { members: includeView.members } });
  if (!activity) invisible();
  const reviews = await tx.activityReview.findMany({
    where: { activity_id: activity.id, ...(reviewId ? { id: reviewId }
      : { OR: [{ revision: activity.working_revision }, { status: 'pending' }] }) },
  });
  const pointers = [activity.working_revision, activity.published_revision, ...reviews.flatMap(r => [r.revision, r.previous_revision])];
  const revisions = await tx.activityRevision.findMany({
    where: { activity_id: activity.id, revision: { in: pointers.filter((rev): rev is number => rev !== null) } },
  });
  return { ...activity, reviews, revisions };
}

/** 列表、日程与管理详情共用的读取视图：活动行加已取回的版本快照。 */
export type PageRow = {
  id: string;
  activity_code: string;
  status: string;
  version: number;
  working_revision: number;
  published_revision: number | null;
  members: LoadedActivity['members'];
  revisions: LoadedActivity['revisions'];
  reviews: { id: string; status: string }[];
  registrations?: { status: string; item_id: string }[];
};

export function publishedRevision(row: Pick<PageRow, 'published_revision' | 'revisions'>) {
  return row.revisions.find(
    (r) => r.revision === row.published_revision && r.revision_state === 'approved',
  );
}

export function workingRevision(
  row: Pick<PageRow, 'working_revision' | 'published_revision' | 'revisions'>,
) {
  // The write pointer stays at the latest revision, including after rejection or withdrawal.
  const latest = row.revisions.find((r) => r.revision === row.working_revision);
  if (latest?.revision_state === 'pending_review' || latest?.revision_state === 'draft')
    return latest;
  return publishedRevision(row) ?? latest;
}

export function registrationPhase(input: ActivityInput, now: number, end: number | undefined) {
  if (!input.registration_opens_at || !input.registration_closes_at) return 'unavailable';
  if (now >= Date.parse(input.registration_closes_at) || now >= (end ?? Infinity))
    return 'closed';
  return now < Date.parse(input.registration_opens_at) ? 'not_open' : 'open';
}

export function project(
  row: PageRow,
  scope: 'working' | 'published' | 'public' | 'public-detail',
  now: Date,
): View | null {
  const management = scope === 'working' || scope === 'published';
  const published = publishedRevision(row);
  const rev = scope === 'working' ? workingRevision(row) : published;
  if (!rev) return null;
  const input = rev.content as unknown as ActivityInput;
  let is_ongoing = false;
  let registration_phase: View['registration_phase'] = 'unavailable';
  if (row.status === 'published') {
    const schedule = (published?.content as unknown as ActivityInput | undefined)?.schedule;
    const t = now.getTime();
    const bounds = activityBounds(schedule);
    const publishedEnd = lastServiceEnd(schedule, bounds?.end);
    is_ongoing = !!bounds && bounds.start <= t && publishedEnd !== undefined && t < publishedEnd;
    const selectedEnd = rev === published ? publishedEnd : lastServiceEnd(input.schedule);
    registration_phase = registrationPhase(input, t, selectedEnd);
  }
  const pendingReview = management ? row.reviews.find(review => review.status === 'pending') : undefined;
  const item: View = {
    ...input,
    id: row.id,
    version: row.version,
    activity_code: row.activity_code,
    status: row.status as View['status'],
    owner_display_name: row.members[0].account.display_name,
    owner_account_id: row.members[0].account_id,
    registration_phase,
    schedule_revision: rev.revision,
    revision_state: rev.revision_state as View['revision_state'],
    state_evaluated_at: now.toISOString(),
    is_ongoing,
    ...(management && {
      has_pending_review: pendingReview !== undefined,
      current_review_id: pendingReview?.id,
    }),
    ...(row.published_revision !== null && { published_revision: row.published_revision }),
  };
  if (!management) {
    const own = row.registrations?.find(r => r.status === 'accepted') ?? row.registrations?.[0];
    if (own && input.registration_mode !== 'batch') item.my_registration_status = own.status as View['my_registration_status'];
    if (scope === 'public') {
      delete item.questions;
      delete item.registration_items;
    }
    if (scope !== 'public-detail' || own?.status !== 'accepted') {
      delete item.group_join_instructions;
      delete item.group_qr_id;
    }
  }
  return item;
}

type Query = Record<string, string>;
export function pagination(query: Query) {
  const page = Number(query.page ?? 1),
    page_size = Number(query.page_size ?? 20);
  if (!Number.isSafeInteger(page) || page < 1) invalid('page', '页码必须为正整数');
  if (!Number.isInteger(page_size) || page_size < 1 || page_size > 100)
    invalid('page_size', '每页显示 1 至 100 条');
  return { page, page_size, skip: (page - 1) * page_size };
}
