import { hourColumns, hourSheet } from '@hongyan/contracts/uploads';
import { randomUUID } from 'node:crypto';
import { demoPeople } from './demo-accounts.mjs';
import { demoActivities } from './demo-scenarios.mjs';
import { content as validateContent } from '../dist/activities/validation.js';
import { exportWorkbook } from '../dist/workbook.js';
import { digest } from '../dist/hours/batch-data.js';
import { previewActivityHours } from '../dist/hours/preview-context.js';
import { reviewBatch, submitBatch } from '../dist/hours/batch-review.js';
import { warningSnapshot } from '../dist/hours/warnings.js';
import { beijingDay } from '../dist/hours/values.js';
import { Database } from '../dist/database.js';
import { permanentAdmins, validRoleAt } from '../dist/auth/account-access.js';
import { hashPassword } from '../dist/auth/password.js';

const now = new Date();
const today = Date.parse(beijingDay(now) + 'T00:00:00+08:00');
const day = offset => beijingDay(new Date(today + offset * 86400000));
const at = (offset, time) => new Date(day(offset) + 'T' + time + ':00+08:00');

function activityContent(scene, splitRoles) {
  const d = scene.serviceDay;
  return validateContent({
    title: scene.title, description: scene.description, beneficiaries: '在校师生及访客',
    campus: scene.campus, location: scene.location, meeting_point: scene.meeting_point,
    transport_notes: '请步行至集合地点', capacity: 30,
    registration_opens_at: at(d - 10, '09:00').toISOString(),
    registration_closes_at: at(d - 2, '18:00').toISOString(),
    schedule: { schedule_type: 'continuous', starts_at: at(d, '09:00').toISOString(), ends_at: at(d, '11:00').toISOString() },
    questions: [], waitlist_capacity: 6,
    ...(splitRoles ? {
      registration_mode: 'batch', allow_multiple_roles: true, allow_multiple_slots: true,
      registration_items: ['入校引导岗', '场馆讲解岗'].map((role, i) => ({
        id: randomUUID(), role, capacity: 15, waitlist_capacity: 3,
        starts_at: at(d, i ? '10:00' : '09:00').toISOString(), ends_at: at(d, i ? '11:00' : '10:00').toISOString(),
      })),
    } : { registration_mode: 'whole' }),
    precautions: '请提前到达集合地点', related_notes: '负责人审核报名后发布录取结果',
    hours_rule_text: '按实际服务和审核结果认定', hours_import_date: day(d + 2),
    contacts: ['志协办公室'], group_join_instructions: '录取后向负责人领取群号',
  }, true);
}

async function acceptedRegistration(tx, activityId, participant, ownerId, submittedAt, acceptedAt) {
  await tx.registration.create({ data: {
    activity_id: activityId, student_id: participant.student.id, status: 'accepted', version: 2,
    submitted_at: submittedAt, history: { create: [
      { version: 1, status: 'submitted', submitted_at: submittedAt, changed_at: submittedAt, actor_id: participant.account_id },
      { version: 2, status: 'accepted', submitted_at: submittedAt, changed_at: acceptedAt, actor_id: ownerId },
    ] },
  } });
}

async function creditService(tx, activity, participant, owner, reviewer, { title: name, serviceDay }) {
  const serviceDate = day(serviceDay);
  const fileName = name + '时长录入.xlsx';
  const contents = exportWorkbook({
    name: hourSheet, headers: hourColumns,
    rows: [[participant.student.student_no, participant.display_name, activity.activity_code, serviceDate, 2, '完成巡查并提交清单', '无']],
  });
  const source = await tx.hourImportFile.create({ data: {
    activity_id: activity.id, name: fileName, purpose: 'hour_import_source', size: contents.length, contents,
  } });
  const submittedAt = new Date();
  const { rows, ...summary } = await previewActivityHours(tx, owner, activity.id, source,
    { mode: 'new', schedule_revision: 1, now: submittedAt });
  if (summary.error_count || summary.valid_count !== 1) throw Error('体验巡查工作簿未通过业务校验');
  const id = randomUUID(), source_hash = digest(contents);
  await tx.hourImportBatch.create({ data: {
    id, activity_id: activity.id, source_file_id: source.id, mode: 'new', status: 'ready',
    submitted_by: owner.account_id, validation_by: owner.account_id, created_at: submittedAt,
    metadata: { activity_title: name, activity_code: activity.activity_code, batch_code: 'H-' + id,
      source_file_name: fileName, source_hash, schedule_revision: 1 },
    summary: { ...summary, ...warningSnapshot(summary.warnings), progress: 100 },
    rows: { create: rows.map(row => ({
      row_number: row.row_number, action: row.action, needs_review: !!row.misconduct_requires_review, detail: row,
    })) },
  } });
  const authorized = (actor, role) => async () => {
    await tx.account.findFirstOrThrow({ where: { id: actor.account_id, active: true,
      roles: { some: { role, ...validRoleAt(now) } },
    } });
    return actor;
  };
  const submitted = await submitBatch(tx, activity.id, id, { expected_version: 1, source_hash }, owner, submittedAt, authorized(owner, 'organizer'));
  await reviewBatch(tx, activity.id, id, { expected_version: submitted.version,
    decision: 'approved', reason: '已核对巡查清单及两小时服务记录' }, reviewer, new Date(), authorized(reviewer, 'reviewer'));
}

async function scenarioAccount(tx, key, person, { trial, existingAccounts, staffPassword, adminPassword }) {
  const student = person.roles.includes('student');
  const username = trial ? (student ? '99' + person.username.slice(2) : 'trial.' + key) : person.username;
  const select = { id: true, display_name: true, roles: { select: { role: true } },
    student: { select: { id: true, student_no: true } } };
  const where = { username };
  if (existingAccounts) return tx.account.findUniqueOrThrow({ where, select });

  const password = student ? username.slice(-6) : key === 'admin' ? adminPassword : staffPassword;
  const data = {
    username, display_name: trial ? '测试' + person.name : person.name,
    password_hash: trial ? null : await hashPassword(password),
    must_change_password: trial || student,
    roles: { create: person.roles.map(role => ({ role })) },
    ...(student && { student: { create: { student_no: username } } }),
  };
  if (trial) return tx.account.create({ data, select });
  return tx.account.upsert({ where, select, update: {}, create: data });
}

export async function seedScenarios(tx, options) {
  const { trial, existingAccounts, coreOnly, adminPassword } = options;
  const accounts = {};
  for (const [key, person] of Object.entries(demoPeople)) {
    if (key === 'admin' && (trial || existingAccounts || !adminPassword)) continue;
    const row = await scenarioAccount(tx, key, person, options);
    accounts[key] = { account_id: row.id, display_name: row.display_name, student: row.student, roles: row.roles.map(g => g.role) };
  }
  if (!existingAccounts && !(await tx.$queryRaw`SELECT id FROM (${permanentAdmins}) admins LIMIT 1`).length)
    throw Error('建种需要至少一名可登录的长期技术管理员。首次建种请设置独立的 DEMO_ADMIN_PASSWORD，已有同名账号时请核对其状态');

  const { teacher } = accounts;
  for (const original of Object.values(demoActivities)) {
    const splitRoles = trial && original.status === 'pending_review';
    const scene = trial ? { ...original, title: '【测试】' + original.title, ...(splitRoles && { serviceDay: 5 }) } : original;
    const { status, serviceDay } = scene;
    if (coreOnly && status === 'completed') continue;
    if (await tx.activity.findUnique({ where: { activity_code: scene.code } })) continue;
    const pending = status === 'pending_review';
    const owner = pending ? accounts.applicant : accounts.owner;
    const members = [{ account_id: owner.account_id, member_role: 'owner' }];
    if (status === 'published') {
      for (const member of [accounts.helper, accounts.dual])
        members.push({ account_id: member.account_id, member_role: 'collaborator' });
    }
    const created = at(serviceDay - 12, '10:00');
    const approved = at(serviceDay - 11, '10:00');
    const reviewId = randomUUID();
    const activity = await tx.activity.create({ data: {
      activity_code: scene.code, status, working_revision: 1, published_revision: pending ? null : 1,
      members: { create: members }, revisions: { create: {
        revision: 1, revision_state: pending ? 'pending_review' : 'approved',
        content: activityContent(scene, splitRoles), created_by: owner.account_id,
        created_at: pending ? now : created, approved_at: pending ? null : approved,
      } },
      reviews: { create: { id: reviewId, revision: 1, submitted_by: owner.account_id,
        created_at: pending ? now : created, status: pending ? 'pending' : 'approved',
        reviewed_by: pending ? null : teacher.account_id, reviewed_at: pending ? null : approved } },
    }, select: { id: true, activity_code: true } });
    if (pending) continue;
    const source = { activity_id: activity.id, revision: 1 };
    await tx.auditEvent.create({ data: {
      actor_id: teacher.account_id, action: 'review_activity', resource_type: 'activity_review',
      resource_id: reviewId, created_at: approved,
      before: { ...source, status: 'pending', published_revision: null },
      after: { ...source, status: 'approved', published_revision: 1 },
    } });
    const participant = status === 'completed' ? accounts.student : accounts.helper;
    const accept = person => acceptedRegistration(tx, activity.id, person, owner.account_id,
      at(serviceDay - 9, '10:00'), at(serviceDay - 8, '16:00'));
    await accept(participant);
    if (coreOnly) continue;
    if (status === 'completed') {
      if (trial) await accept(accounts.helper); // 模拟一名已录取、表内未列且没有其他入账的学生。
      await creditService(tx, activity, participant, owner, teacher, scene);
      if (trial) await tx.notificationEvent.updateMany({
        where: { activity_id: activity.id, event_type: 'hours_result' },
        data: { status: 'failed', attempt_count: 6, last_error: '【测试】模拟投递失败，可在后台重试' },
      });
    } else await tx.notice.create({ data: {
      activity_id: activity.id, title: '读书角整理集合提醒', body: '请在活动室一层大厅集合，向负责人领取书架清单',
      published_by: owner.account_id, notice_kind: 'other', requires_ack: true,
      receipts: { create: { student_id: participant.student.id } },
    } });
  }
}

if (import.meta.main) {
  const existingAccounts = process.argv.includes('--existing-accounts');
  const coreOnly = process.argv.includes('--core-activities');
  const { DEMO_ADMIN_PASSWORD: adminPassword, DEMO_STAFF_PASSWORD: staffPassword, HY_DEMO_DATABASE: target } = process.env;
  if (!existingAccounts && (!staffPassword || staffPassword.length < 12))
    throw Error('请设置至少 12 字符的 DEMO_STAFF_PASSWORD');
  if (adminPassword && (adminPassword.length < 12 || adminPassword === staffPassword))
    throw Error('技术管理员体验账号需要独立且至少 12 字符的凭证');
  const db = new Database();
  try {
    await db.$transaction(async tx => {
      const [{ name, local }] = await tx.$queryRaw`
        SELECT current_database() AS name, inet_server_addr() IN ('127.0.0.1', '::1') AS local`;
      if (!target || name !== target || name.startsWith('hy_trial_') || (!local && !/^hy_test_[a-f0-9]{32}$/.test(name)))
        throw Error('仅允许向 HY_DEMO_DATABASE 指定的本机体验库或独立回归库装载');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('hongyan-demo-seed'))`;
      await seedScenarios(tx, { existingAccounts, coreOnly, staffPassword, adminPassword });
    }, { timeout: 30000 });
    console.log('体验账号与活动已就绪');
  } finally {
    await db.$disconnect();
  }
}
