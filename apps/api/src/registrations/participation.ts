import type { Participation } from '@hongyan/contracts/types';
import { parseActivityFilters, publicActivityStatuses } from '../activities/filters.js';
import { activityViews } from '../activities/list.js';
import type { Tx } from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { approvedOrigin } from '../hours/read-ledger.js';
import { invalid, isUuid } from '../http.js';
import { registrationView } from './registration.js';

export const pendingRequests = { where: { status: 'pending' }, select: { id: true, kind: true } };

export function pendingRequestId([pending]: { id: string; kind: string }[]) {
  if (!pending) return {};
  return pending.kind === 'exit' ? { pending_exit_request_id: pending.id } : { pending_restoration_request_id: pending.id };
}

export async function participationPage(tx: Tx, student_id: string, query: Record<string, string>) {
  const { activity_id, status, q } = query;
  if (activity_id !== undefined && !isUuid(activity_id)) invalid('activity_id', '活动编号无效');
  parseActivityFilters({ q }, false);
  const own = { student_id };
  const ledger = { ...own, ...approvedOrigin };
  // 从活动表取页。状态只筛选活动，命中后仍展示本人的所有报名项。
  const where: Prisma.ActivityWhereInput = {
    id: activity_id, deleted_at: null, published_revision: { not: null },
    status: { in: [...publicActivityStatuses, 'archived'] },
  };
  if (status && status !== 'unregistered') {
    where.registrations = { some: { student_id, status } };
  } else {
    where.OR = [
      { hour_records: { some: ledger } }, { incidents: { some: own } }, { hour_appeals: { some: own } },
    ];
    if (status === 'unregistered') where.registrations = { none: own };
    else where.OR.push({ registrations: { some: own } });
  }
  const { items: activities, total, page, page_size } = await activityViews(tx, where, 'public',
    { q: q?.trim(), page: query.page, page_size: query.page_size }, { range: undefined });
  const result = { total, page, page_size };
  const ids = activities.map(a => a.id);
  if (!ids.length) return { items: [], ...result };
  const records = await tx.activity.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      registrations: { where: own, orderBy: [{ submitted_at: 'desc' }, { id: 'asc' }], include: { exit_requests: pendingRequests } },
      _count: { select: { incidents: { where: own }, hour_appeals: { where: own } } },
    },
  });
  const byActivity = new Map(records.map(r => [r.id, r]));
  const hours = await tx.hourRecord.groupBy({
    by: ['activity_id'], where: { ...ledger, activity_id: { in: ids }, status: 'current' }, _sum: { hours: true },
  });
  const totals = new Map(hours.map(r => [r.activity_id, r._sum.hours?.toFixed(1)]));
  const items = activities.map(({ id, activity_code, title, status, schedule, campus, location }): Participation => {
    const { registrations, _count } = byActivity.get(id)!;
    const scope = status !== 'archived' ? 'public' : registrations.some(r => r.status === 'accepted') ? 'mine' : undefined;
    return {
      activity_id: id, activity_code, activity_title: title, activity_status: status,
      ...(scope && { activity_scope: scope, schedule, campus, location }),
      registrations: registrations.map(r => ({ ...registrationView(r), ...pendingRequestId(r.exit_requests) })),
      total_hours: totals.get(id) ?? '0.0', incident_count: _count.incidents, appeal_count: _count.hour_appeals,
    };
  });
  return { items, ...result };
}
