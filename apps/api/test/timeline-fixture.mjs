import { randomUUID } from 'node:crypto';
import { demoActivities } from '../scripts/demo-scenarios.mjs';

const day = 86_400_000;

export const atTime = (date, time) => date + 'T' + time + ':00+08:00';

export function dailySchedule(date, start = '10:00') {
  return { schedule_type: 'continuous', starts_at: atTime(date, start), ends_at: atTime(date, '12:00') };
}

export function threeSlotSchedule(before, anchor) {
  return {
    schedule_type: 'custom',
    duration_start_date: before,
    duration_end_date: anchor,
    slots: [
      { starts_at: atTime(before, '09:15'), ends_at: atTime(before, '11:30') },
      { starts_at: atTime(anchor, '09:30'), ends_at: atTime(anchor, '10:45') },
      { starts_at: atTime(anchor, '14:15'), ends_at: atTime(anchor, '15:45') },
    ],
  };
}

const firstRevision = (db, activity_code) => db.activityRevision.findFirstOrThrow({
  where: { activity: { activity_code }, revision: 1 },
  select: { activity_id: true, content: true },
});

// 预先分配活动 ID，按表批量写入，确保负责人和版本指向同一项活动。
export async function seedActivities(db, entries) {
  const rows = entries.map(entry => ({ id: randomUUID(), ...entry }));
  await db.$transaction([
    db.activity.createMany({ data: rows.map(({ id, code, status }) => ({
      id, activity_code: code, status, working_revision: 1, published_revision: status === 'published' ? 1 : null,
    })) }),
    db.activityRevision.createMany({ data: rows.map(({ id, ownerId, content, status, approvedAt }) => ({
      activity_id: id, revision: 1, revision_state: status === 'published' ? 'approved' : status,
      approved_at: approvedAt, created_by: ownerId, content,
    })) }),
    db.activityMember.createMany({ data: rows.map(({ id, ownerId }) => ({
      activity_id: id, account_id: ownerId, member_role: 'owner',
    })) }),
  ]);
  return rows;
}

export async function publishSchedules(db, ownerUsername, entries) {
  const { content } = await firstRevision(db, demoActivities.open.code);
  const owner = await db.account.findUniqueOrThrow({ where: { username: ownerUsername }, select: { id: true } });
  await seedActivities(db, entries.map(({ code, title, schedule, ownerId = owner.id }) =>
    ({ code, ownerId, status: 'published', approvedAt: new Date(), content: { ...content, title, schedule } })));
}

function numberedEntries(codePrefix, titlePrefix, date, count) {
  const width = String(count).length;
  const schedule = dailySchedule(date);
  return Array.from({ length: count }, (_, i) => {
    const number = String(i + 1).padStart(width, '0');
    return { code: codePrefix + number, title: titlePrefix + ' ' + number, schedule };
  });
}

export async function createScheduleDataset(
  db,
  { codePrefix, titlePrefix, date, count, ownerUsername = '0000000003', extra = [] },
) {
  const entries = numberedEntries(codePrefix, titlePrefix, date, count);
  await publishSchedules(db, ownerUsername, [...entries, ...extra]);
  return { codes: entries.map(entry => entry.code) };
}

export async function updateScheduleActivity(db, code, changes) {
  const { activity_id, content } = await firstRevision(db, code);
  return db.activityRevision.update({
    where: { activity_id_revision: { activity_id, revision: 1 } },
    data: { content: { ...content, ...changes } },
  });
}

export async function presetRegistration(db, { activityCode, studentNo, status }) {
  const student = await db.student.findUniqueOrThrow({ where: { student_no: studentNo } });
  const activity = await db.activity.findUniqueOrThrow({ where: { activity_code: activityCode } });
  return db.registration.upsert({
    where: { activity_id_student_id_item_id: { activity_id: activity.id, student_id: student.id, item_id: '00000000-0000-0000-0000-000000000000' } },
    update: { status },
    create: { activity_id: activity.id, student_id: student.id, status },
  });
}

/**
 * 独立库里的日程演示数据：一项当天正在进行的活动、一项跨两天共三段的多时段活动，
 * 以及 41 项分页演示数据（`TL-9201`–`TL-9241`，第 21 项归首位负责人）。
 * 日期按运行时刻推导，页面回归直接从返回值取窗口，不再依赖写死的示例日期。
 */
export async function createScheduleDemo(db) {
  const owner = await db.account.findUniqueOrThrow({ where: { username: '0000000003' }, select: { id: true, display_name: true } });
  const beijing = new Date(Date.now() + 8 * 3600_000);
  const dateAt = (offset) =>
    new Date(beijing.getTime() + offset * day).toISOString().slice(0, 10);
  // 锚点固定为下一个周三，前一天为周二，两者必在同一自然周内。
  const toWednesday = (3 - beijing.getUTCDay() + 7) % 7;
  const anchorOffset = toWednesday < 3 ? toWednesday + 7 : toWednesday;
  const anchor = dateAt(anchorOffset);
  const before = dateAt(anchorOffset - 1);
  const paged = dateAt(anchorOffset + 35);
  const entries = numberedEntries('TL-92', '分页演示', paged, 41);
  // 第 21 项是乙负责人唯一的分页样例，目标在第 2 页，后面还有第 3 页。
  entries[20].ownerId = owner.id;
  await publishSchedules(db, '0000000004', [
    { code: 'TL-9001', title: '校园服务丙', ownerId: owner.id, schedule: threeSlotSchedule(before, anchor) },
    { code: 'TL-9002', title: '正在进行演示', ownerId: owner.id, schedule: {
      schedule_type: 'continuous',
      starts_at: new Date(Date.now() - 3600_000).toISOString(),
      ends_at: new Date(Date.now() + 3600_000).toISOString(),
    } },
    ...entries,
  ]);
  return { anchor, before, paged, pagedOwner: owner };
}

/**
 * 同一项每周活动的获批版 A 与待审版 B：A 是当日的两条例行时段；
 * B 排除原日期取消当日例行时段，再用补充时段补办 16:15，展开后只剩这一段。
 * 两版挂在同一项活动上，驳回与批准各能观察到一版。
 */
export async function createWeeklyRevisionPair(db, { activityCode, title, date, ownerUsername }) {
  const { content: template } = await firstRevision(db, demoActivities.open.code);
  const owner = await db.account.findUniqueOrThrow({ where: { username: ownerUsername }, select: { id: true } });
  // 审核的是本场周活动，报名窗口随测试锚点移动。
  const previousDay = new Date(Date.parse(date) - day).toISOString().slice(0, 10);
  const content = { ...template, title, registration_opens_at: atTime(previousDay, '09:00'),
    registration_closes_at: atTime(previousDay, '18:00') };
  // 服务端按本地日期的 ISO 星期展开周规则：周一为 1，周日为 7。
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay() || 7;
  const rule = (start_time, end_time) => ({
    weekday,
    start_time,
    end_time,
    end_day_offset: 0,
  });
  const approved = {
    schedule_type: 'weekly',
    duration_start_date: date,
    duration_end_date: date,
    weekly_slots: [rule('09:30', '10:45'), rule('14:15', '15:45')],
  };
  const pending = {
    ...approved,
    duration_end_date: new Date(Date.parse(date) + day).toISOString().slice(0, 10),
    excluded_dates: [date],
    additional_slots: [{ starts_at: atTime(date, '16:15'), ends_at: atTime(date, '17:15') }],
  };
  const activity = await createRevisionPair(db, { activityCode, owner, content, approved, pending, previousRevision: 1 });
  return { activity, pending, owner };
}

export async function createRevisionPair(db, { activityCode, owner, content, approved, pending, previousRevision }) {
  const activity = await db.activity.create({ data: {
    activity_code: activityCode, status: 'published', working_revision: 2, published_revision: 1,
    members: { create: { account_id: owner.id, member_role: 'owner' } },
    revisions: { create: [
      { revision: 1, revision_state: 'approved', approved_at: new Date(), created_by: owner.id,
        content: { ...content, schedule: approved } },
      { revision: 2, revision_state: 'pending_review', created_by: owner.id,
        content: { ...content, schedule: pending } },
    ] },
  } });
  await db.activityReview.create({
    data: { activity_id: activity.id, revision: 2, previous_revision: previousRevision, submitted_by: owner.id },
  });
  return activity;
}
