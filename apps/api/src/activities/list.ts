import { pageSize } from '@hongyan/contracts/fields';
import type { ActivityWindow } from './filters.js';
import type { Activity as View, ListManagedActivitiesData } from '@hongyan/contracts/types';
import { Prisma } from '../generated/prisma/client.js';
import { type Database, type Tx, readSnapshot } from '../database.js';
import { denied, invalid, pagination } from '../http.js';
import { includeView, project, workingRevision, type PageRow } from './read.js';
import { campusValues, matchesCampus, serviceWindow } from '@hongyan/contracts/activity';
import { eligibleOrganizer } from '../auth/account-access.js';

type Query = Record<string, string>;
type Scope = Parameters<typeof project>[1];
type ListOptions = {
  studentId?: string;
  projection?: NonNullable<ListManagedActivitiesData['query']>['projection'];
  showOwnerAvailability?: boolean;
  range: ActivityWindow | undefined;
  outsideWindow?: (start: number, end: number) => void;
};

function contentFilter(
  q: Query,
  range: ActivityWindow | undefined,
  outsideWindow: ListOptions['outsideWindow'],
) {
  return (a: View) => {
    if (q.status && a.status !== q.status) return false;
    if (q.q && ![a.title, a.activity_code].some(value => value.includes(q.q))) return false;
    if (q.campus && !matchesCampus(a.campus, q.campus)) return false;
    if (q.registration_phase && a.registration_phase !== q.registration_phase) return false;
    if (q.is_ongoing && a.is_ongoing !== (q.is_ongoing === 'true')) return false;
    if (!range) return true;
    const period = serviceWindow(a.schedule);
    if (!period) return false;
    if (period.start < range.to && period.end > range.from) return true;
    outsideWindow?.(period.start, period.end);
    return false;
  };
}

// Keep the existing role/owner predicate in Prisma. Only identifiers cross the boundary before SQL
// selects the exact page; revision JSON, owners and registrations are fetched for that page alone.
async function filterVersionPage(tx: Tx, where: Prisma.ActivityWhereInput, scope: Scope, q: Query,
  skip: number, take: number) {
  const accessible = await tx.activity.findMany({ where, select: { id: true } });
  if (!accessible.length) return { ids: [] as string[], total: 0 };
  const useWorking = Prisma.sql`(w.revision_state IN ('draft','pending_review') OR p.revision IS NULL)`;
  const content = scope === 'working'
    ? Prisma.sql`(CASE WHEN ${useWorking} THEN w.content ELSE p.content END)` : Prisma.sql`p.content`;
  const conditions = [scope === 'working' ? Prisma.sql`(p.revision IS NOT NULL OR w.revision IS NOT NULL)`
    : Prisma.sql`p.revision IS NOT NULL`];
  if (q.q) conditions.push(Prisma.sql`(strpos(${content}->>'title', ${q.q}) > 0 OR strpos(a.activity_code, ${q.q}) > 0)`);
  if (q.campus) conditions.push(Prisma.sql`COALESCE(${content}->>'campus','') = ANY(${campusValues(q.campus)}::text[])`);
  if (q.review_status) conditions.push(Prisma.sql`CASE WHEN ${useWorking} THEN w.revision_state
    ELSE p.revision_state END = ${q.review_status}`);
  const workingJoin = scope === 'working' || q.review_status
    ? Prisma.sql`LEFT JOIN activity_revision w ON w.activity_id=a.id AND w.revision=a.working_revision`
    : Prisma.empty;
  const [result] = await tx.$queryRaw<{ ids: string[]; total: number }[]>`
    WITH filtered AS MATERIALIZED (
      SELECT a.id, a.activity_code FROM activity a
      LEFT JOIN activity_revision p ON p.activity_id=a.id AND p.revision=a.published_revision AND p.revision_state='approved'
      ${workingJoin}
      WHERE a.id = ANY(${accessible.map(a => a.id)}::uuid[]) AND ${Prisma.join(conditions, ' AND ')}
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
      ARRAY(SELECT id FROM filtered ORDER BY activity_code,id LIMIT ${take} OFFSET ${skip}) AS ids`;
  return result!;
}

// 先按白名单提取标题和办理所需字段。选项列表也要按完整安排计算状态、筛选，再去掉这些字段。
const summaryFields = ['campus', 'location', 'schedule', 'registration_opens_at', 'registration_closes_at'] as const;
function revisionContent(managedList: boolean, projection: ListOptions['projection'], includeItems: boolean) {
  if (projection) return Prisma.sql`(
    SELECT jsonb_object_agg(key, value) FROM jsonb_each(r.content)
    WHERE key = ANY(${['title', ...summaryFields]}::text[])
  )`;
  if (managedList) return Prisma.sql`r.content`;
  const excluded = ['questions', 'group_join_instructions', 'group_qr_id'];
  if (!includeItems) excluded.push('registration_items');
  return Prisma.sql`r.content - ${excluded}::text[]`;
}

/**
 * 先按权限与筛选限定范围，再在同一数据库快照内计数、取页。
 * 列表与日程共用这一实现，保证同一范围、窗口和筛选下结果一致。
 */
export async function activityViews(
  tx: Tx,
  where: Prisma.ActivityWhereInput,
  scope: Scope,
  q: Query,
  { studentId, projection, showOwnerAvailability = false, range, outsideWindow }: ListOptions,
  onTimelineActivity?: (view: View, matches: boolean, row: PageRow) => void,
) {
  const { page, page_size, skip } = pagination(q);
  const matches = contentFilter(q, range, outsideWindow);
  const management = scope === 'working' || scope === 'published';
  const now = new Date();
  const availableOwner: Prisma.ActivityMemberWhereInput = { member_role: 'owner', account: eligibleOrganizer(now) };
  if (q.owner_unavailable !== undefined) {
    if (!showOwnerAvailability) denied();
    if (!['true', 'false'].includes(q.owner_unavailable)) invalid('owner_unavailable', '待接管筛选值无效');
    const members = q.owner_unavailable === 'true' ? { none: availableOwner } : { some: availableOwner };
    where = { AND: [where, { members }] };
  }
  const byVersion = !!(q.q || q.campus || q.review_status);
  const byTime = !!(q.registration_phase || q.is_ongoing || range);
  const filtered = byVersion && !byTime && !onTimelineActivity
    ? await filterVersionPage(tx, where, scope, q, skip, page_size) : undefined;
  if (filtered) where = { id: { in: filtered.ids } };
  const derived = byTime || (byVersion && !filtered);
  const items: View[] = [];
  let total = filtered?.total ?? (derived ? 0 : await tx.activity.count({ where }));
  const take = derived ? pageSize.maximum : page_size;
  const includeItems = scope === 'public-detail' || (!!onTimelineActivity && q.scope === 'mine');
  const content = revisionContent(management && !onTimelineActivity, projection, includeItems);
  const needWorking = scope === 'working' || (management && !!q.review_status);
  let cursor: string | undefined;
  // Simple lists can go straight to the requested page. Derived filters must count every match.
  while (derived || skip < total) {
    const rows = await tx.activity.findMany({
      where,
      orderBy: [{ activity_code: 'asc' }, { id: 'asc' }],
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : { skip: derived || filtered ? 0 : skip }),
      include: {
        members: includeView.members,
        _count: showOwnerAvailability && { select: { members: { where: availableOwner } } },
        reviews: management && {
          where: { status: 'pending' },
          select: { id: true, status: true },
        },
        registrations: studentId
          ? { where: { student_id: studentId }, select: { status: true, item_id: true } }
          : false,
      },
    });
    if (!rows.length) break;
    const refs = rows.flatMap((row) => {
      const versions = new Set([
        row.published_revision,
        ...(needWorking ? [row.working_revision] : []),
      ]);
      return [...versions]
        .filter((v) => v !== null)
        .map((revision) => ({ activity_id: row.id, revision }));
    });
    const snapshots = await tx.$queryRaw<PageRow['revisions']>`
      SELECT r.activity_id, r.revision, r.revision_state, ${content} AS content,
             r.created_by, r.created_at, r.approved_at
      FROM activity_revision r
      JOIN jsonb_to_recordset(${JSON.stringify(refs)}::jsonb)
        AS wanted(activity_id uuid, revision int) USING (activity_id, revision)`;
    const byActivity = new Map<string, typeof snapshots>();
    for (const revision of snapshots) {
      const group = byActivity.get(revision.activity_id);
      if (group) group.push(revision);
      else byActivity.set(revision.activity_id, [revision]);
    }
    for (const row of rows) {
      const data: PageRow = {
        ...row,
        revisions: byActivity.get(row.id) ?? [],
        reviews: row.reviews ?? [],
      };
      if (q.review_status && workingRevision(data)?.revision_state !== q.review_status)
        continue;
      const view = project(data, scope, now);
      if (!view) continue;
      const matched = matches(view);
      onTimelineActivity?.(view, matched, data);
      if (!matched) continue;
      if (derived) {
        total++;
        if (total <= skip || items.length === page_size) continue;
      }
      if (projection === 'compact') for (const key of summaryFields) delete view[key];
      items.push(showOwnerAvailability ? { ...view, owner_unavailable: row._count.members === 0 } : view);
    }
    if (!derived || rows.length < take) break;
    cursor = rows[rows.length - 1].id;
  }
  return { items, total, page, page_size, now };
}

export async function activityPage(
  db: Database,
  where: Prisma.ActivityWhereInput,
  scope: Scope,
  q: Query,
  options: ListOptions,
) {
  const { items, total, page, page_size } = await db.$transaction(
    tx => activityViews(tx, where, scope, q, options),
    readSnapshot,
  );
  return { items, total, page, page_size };
}
