import type { Tx } from '../database.js';
import type { Incident, Prisma } from '../generated/prisma/client.js';
import { approvedOrigin, approvedTitles } from './read-ledger.js';

// A finding of no misconduct can still document attendance for a missing-hours claim.
export const recordedParticipation = {
  kind: { in: ['late', 'unregistered_participation'] },
  status: { in: ['pending', 'confirmed', 'rejected'] },
} satisfies Prisma.IncidentWhereInput;

export function incidentParticipants(activity_id: string): Prisma.StudentWhereInput {
  return { OR: [
    { registrations: { some: { activity_id } } },
    { incidents: { some: { activity_id, ...recordedParticipation } } },
    { hour_records: { some: { activity_id, ...approvedOrigin } } },
  ] };
}

type IncidentKey = Pick<Incident, 'id' | 'activity_id' | 'student_id' | 'status'>;

export async function incidentLabels(tx: Tx, rows: IncidentKey[], own: boolean) {
  if (!rows.length) return () => ({});

  const activities = await tx.activity.findMany({
    where: { id: { in: [...new Set(rows.map(row => row.activity_id))] } },
    select: { id: true, activity_code: true, published_revision: true },
  });
  const title = await approvedTitles(tx, activities.map(a => ({ activity_id: a.id, revision: a.published_revision })));
  const labels = new Map(activities.map(a => [a.id, { activity_title: title(a.id, a.published_revision) ?? a.activity_code, activity_code: a.activity_code }]));
  const students = own ? [] : await tx.student.findMany({
    where: { id: { in: [...new Set(rows.map(row => row.student_id))] } },
    select: { id: true, student_no: true, account: { select: { display_name: true } } },
  });
  const names = new Map(students.map(s => [s.id, { student_no: s.student_no, student_name: s.account.display_name }]));
  const revoked = own ? [] : rows.filter(row => row.status === 'revoked').map(row => row.id);
  const events = revoked.length ? await tx.auditEvent.findMany({
    where: { resource_id: { in: revoked }, resource_type: 'incident', action: 'revoked' },
    select: { resource_id: true, actor_id: true, reason: true },
  }) : [];
  const revocations = new Map(events.map(e => [e.resource_id, { revoked_by: e.actor_id, revoke_reason: e.reason ?? undefined }]));
  return (row: IncidentKey) => ({ ...labels.get(row.activity_id), ...names.get(row.student_id), ...revocations.get(row.id) });
}
