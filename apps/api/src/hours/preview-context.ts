import { studentNumber } from '@hongyan/contracts/fields';
import type { ActivitySchedule, RegistrationItem } from '@hongyan/contracts/types';
import type { Actor } from '../auth/session.guard.js';
import { managedScope } from '../activities/read.js';
import type { Tx } from '../database.js';
import { invisible } from '../http.js';
import { previewHourRows, type PreviewOptions } from './preview.js';
import { readHistory, readFactReviews } from './ledger-data.js';
import { parseHourWorkbook } from './workbook.js';
import { serviceDate, validScheduleRevision } from './values.js';

export async function previewActivityHours(
  tx: Tx, actor: Actor, activityId: string,
  source: { name: string; contents: Uint8Array } | { book: Awaited<ReturnType<typeof parseHourWorkbook>> }, options: PreviewOptions,
) {
  const activity = await tx.activity.findFirst({
    where: { id: activityId, ...managedScope(actor) },
    select: { id: true, activity_code: true, published_revision: true },
  });
  if (!activity) return invisible();
  const book = 'book' in source ? source.book : await parseHourWorkbook(source.name, Buffer.from(source.contents));
  const numbers = new Set(book.rows.flatMap(({ student_no }) =>
    student_no?.type === 'text' && studentNumber.test(student_no.value) ? [student_no.value] : []));
  const students = await tx.student.findMany({
    where: { student_no: { in: [...numbers] } },
    select: { id: true, student_no: true, account: { select: { display_name: true } },
      registrations: { where: { activity_id: activityId }, select: {
        item_id: true, history: { orderBy: { version: 'asc' }, select: { submitted_at: true, changed_at: true, status: true } },
      } } },
  });
  const ids = new Map(students.map((student) => [student.student_no, student.id]));
  const keys = new Map<string, { student_id: string; service_date: string }>();
  for (const input of book.rows) {
    const student_id = ids.get(input.student_no?.value ?? '');
    const service_date = serviceDate(input.service_date, book.date_system);
    if (student_id && service_date) keys.set(student_id + '/' + service_date, { student_id, service_date });
  }
  const days = [...keys.values()];
  const history = await readHistory(tx, days);
  // 日累计保留其他活动的记录，只有本活动原账参与安排版本选择。
  const revisions = new Set([activity.published_revision, options.schedule_revision].filter(validScheduleRevision));
  for (const row of history) if (row.activity_id === activity.id) revisions.add(row.origin_schedule_revision);
  const schedules = await tx.$queryRaw<{
    revision: number; schedule: ActivitySchedule; registration_items: RegistrationItem[] | null;
  }[]>`
    SELECT revision, content->'schedule' AS schedule,
      CASE WHEN revision = ${activity.published_revision}::int THEN content->'registration_items' END AS registration_items
    FROM activity_revision
    WHERE activity_id = ${activity.id}::uuid AND revision_state = 'approved' AND revision = ANY(${[...revisions]}::int[])`;
  const published = schedules.find(row => row.revision === activity.published_revision);
  const items = new Map(published?.registration_items?.map(item => [item.id, item]));
  const preview = previewHourRows(book, {
    activity_id: activity.id, activity_code: activity.activity_code, published_revision: activity.published_revision,
    approved_schedules: schedules,
    students: students.map(({ id, student_no, account, registrations }) => ({
      id, student_no, name: account.display_name,
      registrations: registrations.map(({ item_id, history }) => {
        const item = items.get(item_id);
        return { history, starts_at: item?.starts_at, ends_at: item?.ends_at };
      }),
    })),
    history,
    fact_reviews: await readFactReviews(tx, days),
  }, options);
  return { ...preview, template_structure: book.template_structure };
}
