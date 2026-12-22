import { pollUntil } from './poll-until.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { createApp } from '../dist/app.js';
import { audit } from '../dist/audit.js';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { readXlsxSheet } from '../dist/ooxml.js';
import { result, waitForBatch, withFlowAccounts } from './api-client.mjs';
import { xlsxType } from './xlsx-fixture.mjs';
import { seedStudents } from './prepare-test-database.mjs';
import { approveHours, batchPath, hourImports, submitHours } from './hour-http-fixture.mjs';
import { ledgerActivity, ledgerDay, ledgerWorkbook, seedApprovedHours } from './hour-ledger-fixture.mjs';

async function waitExport(client, id) {
  const job = await pollUntil(() => client.read('/exports/' + id),
    item => ['ready', 'failed', 'expired'].includes(item.status), '导出');
  assert.equal(job.status, 'ready', job.error_message);
  assert.equal(job.id, id);
  return job;
}

async function createExport(client, body) {
  const job = result(await client.write('POST', '/exports', body), 202);
  return waitExport(client, job.id);
}

async function download(client, id) {
  const response = await client.raw('/exports/' + id + '/download');
  assert.equal(response.status, 200);
  return { headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

// 同一份导出只解包一次，表格内容、单元格类型和下载响应一起核对。
async function exportSheet(client, input, name) {
  const job = await createExport(client, input);
  const file = await download(client, job.id);
  const sheet = await readXlsxSheet(file.body, name);
  const cells = sheet.rows.map(row => row.cells);
  const rows = cells.map(row => {
    const values = [];
    for (const cell of row) values[cell.column] = cell.text;
    return values.map(value => value ?? '');
  });
  return { job, headers: file.headers, cells, rows };
}

test('业务导出、受控下载与审计查询', { timeout: 120000 }, async t => {
  Logger.overrideLogger(['error']);
  await withFlowAccounts(t, checkExports, ['student', 'owner', 'other', 'helper', 'teacher', 'admin']);
});

async function checkExports({ t, db, app, owner, other, teacher, admin, student: alice, helper: bob }) {
  const ownerAccount = await db.account.findUniqueOrThrow({ where: { username: '0000000002' } });
  const aliceStudent = await db.student.findUniqueOrThrow({ where: { student_no: '0000000001' } });
  const teacherAccount = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
  const bobStudent = await db.student.findUniqueOrThrow({ where: { student_no: '0000000004' } });

  await t.test('新实例保留运行中的任务，并在后续轮询时接管已超时任务', async () => {
    const running = await db.exportJob.create({
      data: {
        actor_id: teacherAccount.id, type: 'admin_students',
        scope: { type: 'admin_students' }, status: 'running',
      },
    });
    const second = await createApp();
    await second.listen(0, '127.0.0.1');
    try {
      await delay(300);
      assert.equal((await db.exportJob.findUniqueOrThrow({ where: { id: running.id } })).status, 'running');
      await db.exportJob.update({
        where: { id: running.id }, data: { updated_at: new Date(Date.now() - 31 * 60_000) },
      });
      await waitExport(teacher, running.id);
    } finally {
      await second.close();
      await db.exportJob.delete({ where: { id: running.id } });
    }
  });

  const synthetic = await seedStudents(db, Array.from({ length: 25 }, (_, index) => ({
    username: '00000031' + String(index).padStart(2, '0'),
    display_name: '合成学生' + String(index).padStart(2, '0'), password_hash: 'fixture', must_change_password: false,
  })), { grantRole: true });
  const rosterActivity = await ledgerActivity(db, ownerAccount.id, '名单导出活动');
  const now = Date.now();
  await db.registration.createMany({ data: synthetic.map(({ id }, index) => ({
    activity_id: rosterActivity.id, student_id: id, status: index < 23 ? 'accepted' : 'rejected',
    submitted_at: new Date(now - (25 - index) * 1000),
  })) });
  const acceptedExpected = [];
  for (let page = 1; page <= 2; page++) {
    const pageData = await owner.read('/organizer/activities/' + rosterActivity.id +
      '/registrations?scope=managed&status=accepted&page_size=20&page=' + page);
    acceptedExpected.push(...pageData.items);
  }
  assert.equal(acceptedExpected.length, 23);

  const hoursActivity = await ledgerActivity(db, ownerAccount.id, '时长导出活动');
  const serviceDate = new Date(ledgerDay(3));
  await seedApprovedHours(db, {
    student_id: aliceStudent.id, activity_id: hoursActivity.id, service_date: serviceDate,
    hours: '2.0', version: 1, status: 'superseded', origin_schedule_revision: 1,
    misconduct_reported: 'none', misconduct_version: 0,
  }, ownerAccount.id);
  await seedApprovedHours(db, {
    student_id: aliceStudent.id, activity_id: hoursActivity.id, service_date: serviceDate,
    hours: '3.0', version: 2, status: 'current', origin_schedule_revision: 1,
    misconduct_reported: 'none', misconduct_version: 0,
  }, ownerAccount.id);

  await t.test('多岗按人选取，导出与名单使用相同的岗位和答卷筛选', async () => {
    const activity = await ledgerActivity(db, ownerAccount.id, '双岗答卷');
    const student = synthetic[0];
    const question = { id: randomUUID(), type: 'text', title: '服务经验', required: true };
    const first = randomUUID(), second = randomUUID();
    const response = await db.questionnaireResponse.create({ data: {
      activity_id: activity.id, student_id: student.id, questions: [question], questionnaire_version: 'test',
      answers: { create: { position: 0, question_id: question.id, title: question.title, type: 'text',
        text: '天文讲解', option_ids: [], labels: [] } },
    } });
    await db.registration.createMany({ data: [first, second].map((item_id, index) => ({
      activity_id: activity.id, student_id: student.id, item_id, item_label: index ? '问询' : '讲解',
      status: 'submitted', response_id: response.id,
    })) });
    const old = await db.questionnaireResponse.create({ data: {
      activity_id: activity.id, student_id: student.id, questions: [question], questionnaire_version: 'old',
      answers: { create: { position: 0, question_id: question.id, title: question.title, type: 'text',
        text: '天文观测', option_ids: [], labels: [] } },
    } });
    const reapplied = await db.registration.findFirstOrThrow({ where: { activity_id: activity.id, item_id: second } });
    await db.registrationHistory.create({ data: { registration_id: reapplied.id, version: 1,
      response_id: old.id, status: 'submitted', submitted_at: new Date('2025-11-02T03:00:00Z') } });
    const path = '/organizer/activities/' + activity.id;
    const people = await owner.read(path + '/participants');
    assert.equal(people.total, 1);
    assert.equal(people.items[0].has_active_registration, true);
    const filter = { item_id: second, answer_filters: JSON.stringify([{ question_id: question.id, answer_text: '天文' }]) };
    const list = await owner.read(path + '/registrations?' + new URLSearchParams(filter));
    assert.equal(list.total, 1);
    assert.equal(list.items[0].item_id, second);
    const { rows: [headers, row, ...others] } = await exportSheet(owner,
      { type: 'activity_roster', activity_id: activity.id, ...filter }, '报名名单');
    assert.equal(others.length, 0);
    assert.equal(row[headers.indexOf('服务经验')], '天文讲解');
    assert.equal(row[headers.indexOf('报名项')], '问询');
    assert.equal(row[headers.indexOf('历史答卷 1 · 服务经验')], '天文观测');
    const staff = await teacher.write('POST', '/exports', { type: 'activity_roster', activity_id: activity.id });
    assert.equal(staff.status, 403);
  });

  let rosterExportId;
  await t.test('后续数据块首次出现的答卷列进入同一个工作簿', async () => {
    const activity = await ledgerActivity(db, ownerAccount.id, '跨块问卷导出');
    const student = synthetic[0];
    const question = { id: randomUUID(), type: 'text', title: '后续数据块的题目', required: true };
    const response = await db.questionnaireResponse.create({ data: {
      activity_id: activity.id, student_id: student.id, questions: [question], questionnaire_version: 'late',
      answers: { create: { position: 0, question_id: question.id, title: question.title, type: 'text',
        text: '后页答案', option_ids: [], labels: [] } },
    } });
    await db.registration.createMany({ data: Array.from({ length: 501 }, (_, i) => ({
      activity_id: activity.id, student_id: student.id, status: 'submitted', item_id: randomUUID(),
      item_label: '岗位'+i, submitted_at: new Date(1700000000000+i), response_id: i === 500 ? response.id : null,
    })) });
    const { rows } = await exportSheet(owner, { type: 'activity_roster', activity_id: activity.id }, '报名名单');
    assert.equal(rows.length, 502);
    assert.equal(rows[0].at(-1), question.title);
    assert.equal(rows[1][4], '岗位0');
    assert.equal(rows[501].at(-1), '后页答案');
  });

  await t.test('跨页名单按筛选导出、逐行核对并限制发起人', async () => {
    const roster = { type: 'activity_roster', activity_id: rosterActivity.id };
    const accepted = { ...roster, registration_status: 'accepted' };
    const { job, headers, cells, rows: rosterRows } = await exportSheet(owner, accepted, '报名名单');
    const rows = rosterRows.slice(1);
    rosterExportId = job.id;
    assert.match(decodeURIComponent(headers.get('content-disposition') ?? ''), /报名名单/);
    assert.deepEqual(rows.map((row) => row[1]), acceptedExpected.map((row) => row.student_no));
    assert.deepEqual(rows.map((row) => row[0]), acceptedExpected.map((row) => row.student_name));
    assert(rows.every((row) => row[3] === '已录取'));
    assert(rows.every((row) => /^0\d{9}$/.test(row[1])));
    assert.equal(cells[1].find(cell => cell.column === 1).type, 'text');

    const selected = acceptedExpected.slice(0, 2);
    const { rows: selectedRows } = await exportSheet(owner,
      { ...roster, registration_ids: selected.map(row => row.id) }, '报名名单');
    assert.deepEqual(selectedRows.slice(1).map(row => row[1]), selected.map(row => row.student_no));

    const { rows: filtered } = await exportSheet(owner, { ...accepted, q: '合成学生07' }, '报名名单');
    assert.equal(filtered.slice(1).length, 1);
    assert.equal(filtered[1][0], '合成学生07');

    assert.equal((await other.request('/exports/' + job.id)).status, 404);
    assert.equal((await teacher.request('/exports/' + job.id)).status, 404);
    assert.equal((await other.request('/exports/' + job.id + '/download')).status, 404);
    assert.equal((await other.write('POST', '/exports',
      { type: 'activity_roster', activity_id: rosterActivity.id }, randomUUID())).status, 404);
  });

  await t.test('后台学生档案可按筛选批量导出，仅教职工可用', async () => {
    const { rows: currentRows } = await exportSheet(teacher,
      { type: 'admin_students', student_ids: [aliceStudent.id] }, '学生档案');
    assert.deepEqual(currentRows[0], ['学号', '姓名', '年级', '班级', '学院', '账号状态']);
    assert.equal(currentRows[1][0], aliceStudent.student_no);

    for (const [index, student] of synthetic.slice(0, 2).entries()) {
      result(await teacher.write('PATCH', '/admin/students/' + student.id, {
        expected_version: student.version, reason: '核对本期名单',
        grade: '2026', class_name: '0000009' + String(index).padStart(3, '0'), college: '信息与通信工程学院',
      }), 200);
    }
    const expected = await teacher.read('/admin/students?grade=2026&q=' + encodeURIComponent('合成学生0') + '&page_size=100');
    assert.equal(expected.total, 2);
    assert.equal((await teacher.write('POST', '/exports', { type: 'admin_students', unsupported: 'x' }, randomUUID())).status, 422);
    const { rows } = await exportSheet(teacher,
      { type: 'admin_students', grade: '2026', q: '合成学生0' }, '学生档案');
    assert.deepEqual(rows[0], ['学号', '姓名', '年级', '班级', '学院', '账号状态']);
    assert.deepEqual(rows.slice(1).map((row) => row[0]), expected.items.map((row) => row.student_no));
    assert.deepEqual(rows.slice(1).map(row => row.slice(2, 5)), [
      ['2026', '0000009000', '信息与通信工程学院'], ['2026', '0000009001', '信息与通信工程学院'],
    ]);
    assert(rows.slice(1).every((row) => row[1].startsWith('合成学生0') && /^0\d{9}$/.test(row[0])));
    const { rows: selectedRows } = await exportSheet(teacher, {
      type: 'admin_students', student_ids: expected.items.slice(0, 2).map(row => row.id),
    }, '学生档案');
    assert.deepEqual(selectedRows.slice(1).map((row) => row[0]), expected.items.slice(0, 2).map((row) => row.student_no));
    assert.equal((await teacher.write('POST', '/exports', {
      type: 'admin_students', student_ids: [randomUUID()],
    }, randomUUID())).status, 422);
    assert.equal((await alice.write('POST', '/exports', { type: 'admin_students' }, randomUUID())).status, 403);
  });

  await t.test('集合回执导出包含已读补发，剔除已确认、已退出', async () => {
    const serviceDay = ledgerDay(-5);
    const activity = await ledgerActivity(db, ownerAccount.id, '回执导出活动', {
      schedule: { schedule_type: 'date_range', duration_start_date: serviceDay, duration_end_date: serviceDay },
    });
    const unreadStudent = synthetic[0];
    const withdrawnStudent = await db.student.findUniqueOrThrow({ where: { student_no: '0000000003' } });
    const recipients = await db.registration.createManyAndReturn({
      data: [unreadStudent, bobStudent, withdrawnStudent].map(student => ({
        activity_id: activity.id, student_id: student.id, status: 'accepted',
      })),
    });
    const notice = result(await owner.write('POST', '/organizer/activities/' + activity.id + '/notices', {
      title: '集合信息导出测试', body: '请确认集合信息', notice_kind: 'gathering',
      requires_ack: true, recipient_mode: 'accepted',
    }), 201);
    assert.equal(notice.recipient_count, 3);
    const exited = recipients.find(row => row.student_id === withdrawnStudent.id);
    const exit = result(await other.write('POST', '/me/exit-requests', {
      registration_id: exited.id, expected_registration_version: exited.version, reason: '时间冲突',
    }), 201);
    result(await owner.write('POST', '/organizer/exit-requests/' + exit.id + '/decision', {
      decision: 'approved', expected_version: exit.version,
    }), 200);
    const [late] = result(await alice.write('POST', '/activities/' + activity.id + '/registrations', {}), 201).items;
    result(await owner.write('POST', '/organizer/registrations/' + late.id + '/decision', {
      decision: 'accepted', expected_version: late.version,
    }), 200);
    await app.get(NoticeWorker).drain();
    const gathering = await pollUntil(() => alice.request('/me/notices?notice_kind=gathering&activity_id=' + activity.id),
      response => response.data?.total === 1, '补发集合通知');
    const [supplement] = gathering.data.items;
    assert.equal(supplement.source_notice_id, notice.id);
    result(await alice.write('POST', '/me/notices/' + supplement.id + '/read'), 200);
    const followUp = () => owner.read('/organizer/notices/' + notice.id +
      '/receipts?follow_up_only=true&page_size=100');
    assert.equal((await followUp()).total, 3);
    result(await bob.write('POST', '/me/notices/' + notice.id + '/ack'), 200);
    const expected = await followUp();
    assert.deepEqual(expected.items.map((row) => row.student_no), [aliceStudent.student_no, unreadStudent.student_no]);
    const { rows } = await exportSheet(owner,
      { type: 'notice_receipts', notice_id: notice.id, follow_up_only: true }, '通知回执');
    assert.deepEqual(rows[0], ['通知：集合信息导出测试']);
    assert.deepEqual(rows[1], ['版本：第 1 版']);
    const data = rows.slice(3);
    assert.deepEqual(data.map((row) => row[0]), expected.items.map((row) => row.student_no));
    assert.deepEqual(data.map((row) => row[2]), ['已读未确认', '未读']);
    assert.equal(data.length, 2);
  });

  await t.test('时长导出的倒序日期与台账筛选一致，拒绝时不创建作业', async () => {
    const before = await db.exportJob.count();
    const dates = { from_date: '2026-11-15', to_date: '2026-11-14' };
    const ledger = await alice.request('/me/hours?' + new URLSearchParams(dates));
    assert.equal(ledger.status, 422);
    for (const [client, scope] of [
      [alice, { type: 'my_hours' }],
      [owner, { type: 'activity_hours', activity_id: hoursActivity.id }],
      [teacher, { type: 'admin_student_hours', student_id: aliceStudent.id }],
    ]) {
      const response = await client.write('POST', '/exports', { ...scope, ...dates });
      assert.equal(response.status, 422);
      assert.deepEqual(response.details, ledger.details);
    }
    assert.equal(await db.exportJob.count(), before);
  });

  await t.test('三种时长范围含历史记录，合计只取 current', async () => {
    const activityExpected = await owner.read('/organizer/activities/' + hoursActivity.id +
      '/hours?include_history=true&page_size=100');
    assert.equal(activityExpected.items.length, 2);
    assert.equal(activityExpected.total_hours, '3.0');
    const { rows: activityRows } = await exportSheet(owner,
      { type: 'activity_hours', activity_id: hoursActivity.id, include_history: true }, '志愿时长');
    assert.deepEqual(activityRows[0], ['姓名', '学号', '活动名称', '活动编号', '服务日期', '时长（小时）', '记录状态']);
    assert.equal(activityRows.length, activityExpected.items.length + 2);
    assert.equal(activityRows.at(-1)[0], '合计（仅当前有效记录）');
    assert.equal(activityRows.at(-1)[5], '3');
    assert.deepEqual(activityRows.slice(1, -1).map((row) => Number(row[5])),
      activityExpected.items.map((row) => Number(row.credited_hours)));
    assert.deepEqual(activityRows.slice(1, -1).map((row) => row[6]),
      activityExpected.items.map((row) => row.status === 'current' ? '当前有效' : '已更正'));

    for (const [client, path, scope] of [
      [alice, '/me/hours', { type: 'my_hours' }],
      [teacher, '/admin/students/' + aliceStudent.id + '/hours', { type: 'admin_student_hours', student_id: aliceStudent.id }],
    ]) {
      const expected = await client.read(path + '?include_history=true&page_size=100');
      assert.equal(expected.total_hours, '3.0');
      const { rows } = await exportSheet(client, { ...scope, include_history: true }, '志愿时长');
      assert.deepEqual(rows[0], ['学生：体验学生（0000000001）']);
      assert.deepEqual(rows[1], ['活动名称', '活动编号', '服务日期', '时长（小时）', '记录状态']);
      assert.equal(rows.at(-1)[3], '3');
      assert.equal(rows.at(-1)[0], '合计（仅当前有效记录）');
      assert.equal(rows.length, expected.items.length + 3);
    }
  });

  await t.test('学生改名后保留原批准行，新名核名、账目更正和三端导出读数一致', async () => {
    const realActivity = await ledgerActivity(db, ownerAccount.id, '真实更正导出活动');
    const day = ledgerDay(5);
    const student = await db.student.findUniqueOrThrow({
      where: { id: bobStudent.id }, include: { account: true },
    });
    async function preview(mode, hours) {
      const bytes = ledgerWorkbook(realActivity, [{ student, day, hours }]);
      const batch = result(await owner.upload(hourImports(realActivity.id), bytes, '真实时长.xlsx',
        { type: xlsxType, fields: { mode } }), 202);
      return waitForBatch(owner, batchPath(batch));
    }
    async function approve(batch) {
      await submitHours(owner, batch);
      const pending = await teacher.read(batchPath(batch));
      await approveHours(teacher, pending);
    }
    const original = await preview('new', '2.0');
    await approve(original);
    const frozenPath = '/hour-imports/' + original.id + '/rows';
    const frozen = (await teacher.read(frozenPath)).items;
    assert.equal(frozen[0].student_name, student.account.display_name);
    const ledgerPath = '/admin/students/' + student.id + '/hours?from_date=' + day + '&to_date=' + day;
    const ledger = await teacher.read(ledgerPath);
    assert.equal(ledger.total_hours, '2.0');
    const rename = result(await teacher.write('PATCH', '/admin/students/' + student.id, {
      expected_version: student.version, name: '核定姓名', reason: '按学院档案修正姓名',
    }), 200);
    const current = await teacher.read(ledgerPath);
    assert.deepEqual(current.items, ledger.items.map(entry => ({ ...entry, student_name: rename.name })));
    assert.equal(current.total_hours, ledger.total_hours);
    assert.deepEqual((await teacher.read(frozenPath)).items, frozen);
    assert.equal((await bob.read('/me')).display_name, rename.name);
    const obsolete = await preview('correction', '3.0');
    assert.equal(obsolete.status, 'invalid');
    assert((await owner.read('/hour-imports/' + obsolete.id + '/rows')).items[0].errors.some(e => e.field === 'student_name'));
    student.account.display_name = rename.name;
    await approve(await preview('correction', '3.0'));
    const query = '?from_date=' + day + '&to_date=' + day + '&include_history=true&page_size=100';
    const activityPage = await owner.read('/organizer/activities/' + realActivity.id + '/hours' + query);
    const minePage = await bob.read('/me/hours' + query);
    const adminPage = await teacher.read('/admin/students/' + bobStudent.id + '/hours' + query);
    for (const page of [activityPage, minePage, adminPage]) {
      assert.equal(page.total_hours, '3.0');
      assert.equal(page.items.length, 2);
      assert.deepEqual(new Set(page.items.map((row) => row.status)), new Set(['current', 'superseded']));
    }
    const { rows, cells } = await exportSheet(owner, {
      type: 'activity_hours', activity_id: realActivity.id,
      from_date: day, to_date: day, include_history: true,
    }, '志愿时长');
    assert.equal(rows[1][0], rename.name);
    assert.equal(rows.at(-1)[5], '3');
    assert.equal(rows.at(-1)[0], '合计（仅当前有效记录）');
    assert.equal(cells[1].find((cell) => cell.column === 1).type, 'text');
    assert.equal(cells[1].find((cell) => cell.column === 5).type, 'number');
    assert.equal(cells.at(-1).find((cell) => cell.column === 5).type, 'number');
    assert.equal(cells[1].find((cell) => cell.column === 0).type, 'text');
  });

  await t.test('活动时长可跨页选择学生导出汇总，每人一行且只计 current', async t => {
    const extra = synthetic[0];
    const record = await seedApprovedHours(db, {
      student_id: extra.id, activity_id: hoursActivity.id, service_date: new Date(ledgerDay(3)),
      hours: '1.5', version: 1, status: 'current', origin_schedule_revision: 1,
      misconduct_reported: 'none', misconduct_version: 0,
    }, ownerAccount.id);
    const selected = [aliceStudent.id, extra.id];
    const { rows, cells } = await exportSheet(owner, {
      type: 'activity_hours', activity_id: hoursActivity.id,
      from_date: ledgerDay(3), to_date: ledgerDay(3), student_ids: selected,
    }, '学生时长汇总');
    assert.deepEqual(rows[0], ['姓名', '学号', '合计时长（小时）']);
    assert.equal(rows.length, 3);
    assert.equal(cells[1].find((cell) => cell.column === 1).type, 'text');
    assert.equal(cells[1].find((cell) => cell.column === 2).type, 'number');
    const byNo = new Map(rows.slice(1).map((row) => [row[1], row]));
    assert.deepEqual(byNo.get('0000000001').slice(0, 2), ['体验学生', '0000000001']);
    assert.equal(byNo.get('0000000001')[2], '3');
    assert.equal(byNo.get(extra.student_no)[2], '1.5');
    assert.equal(rows.slice(1).some((row) => row[1] === synthetic[1].student_no), false);

    const outside = await owner.write('POST', '/exports', {
      type: 'activity_hours', activity_id: hoursActivity.id, student_ids: [synthetic[1].id],
    }, randomUUID());
    assert.equal(outside.status, 422);
    // 所选两人都有时长记录，但其中一人的记录来源未获批准。
    const batch = { id: record.batch_id };
    await db.hourImportBatch.update({ where: batch, data: { status: 'rejected' } });
    t.after(() => db.hourImportBatch.update({ where: batch, data: { status: 'approved' } }));
    const unapproved = await owner.write('POST', '/exports', {
      type: 'activity_hours', activity_id: hoursActivity.id, student_ids: selected,
    }, randomUUID());
    assert.equal(unapproved.status, 422);
    const wrongType = await owner.write('POST', '/exports', {
      type: 'my_hours', student_ids: [aliceStudent.id],
    }, randomUUID());
    assert.equal(wrongType.status, 422);
  });

  await t.test('失权、换账号、过期均不能下载，学生不能取他人时长', async () => {
    assert.equal((await alice.write('POST', '/exports',
      { type: 'admin_student_hours', student_id: bobStudent.id }, randomUUID())).status, 403);
    const missingFile = randomUUID();
    assert.equal((await alice.request('/files/' + missingFile + '/download')).status, 404);
    assert.equal(await db.auditEvent.count({ where: { resource_id: missingFile, resource_type: 'export' } }), 0);
    const myJob = await createExport(alice, { type: 'my_hours' });
    const generic = await alice.raw('/files/' + myJob.id + '/download');
    assert.equal(generic.status, 200);
    assert.deepEqual(Buffer.from(await generic.arrayBuffer()), (await download(alice, myJob.id)).body);
    assert.equal((await bob.request('/files/' + myJob.id + '/download')).status, 404);
    assert.equal((await bob.request('/exports/' + myJob.id)).status, 404);
    assert.equal((await bob.request('/exports/' + myJob.id + '/download')).status, 404);

    const job = await createExport(owner, { type: 'activity_hours', activity_id: hoursActivity.id });
    await db.activityMember.delete({
      where: { activity_id_account_id: { activity_id: hoursActivity.id, account_id: ownerAccount.id } },
    });
    assert.equal((await owner.request('/exports/' + job.id)).status, 404);
    const denied = await owner.request('/exports/' + job.id + '/download');
    assert.equal(denied.status, 404);
    assert.equal((await owner.request('/files/' + job.id + '/download')).status, 404);
    await db.activityMember.create({
      data: { activity_id: hoursActivity.id, account_id: ownerAccount.id, member_role: 'owner' },
    });

    const expiring = await createExport(owner, { type: 'activity_hours', activity_id: hoursActivity.id });
    await db.exportJob.update({ where: { id: expiring.id }, data: { expires_at: new Date(Date.now() - 1000) } });
    const expired = await owner.read('/exports/' + expiring.id);
    assert.equal(expired.status, 'expired');
    const expiredDownload = await owner.request('/exports/' + expiring.id + '/download');
    assert.equal(expiredDownload.status, 409);
    assert.equal((await owner.request('/files/' + expiring.id + '/download')).status, 409);

    for (const [resource, actor, code] of [
      [myJob.id, bobStudent.account_id, 'not_found'],
      [job.id, ownerAccount.id, 'not_found'],
      [expiring.id, ownerAccount.id, 'invalid_state'],
    ]) {
      const events = (await teacher.read('/admin/audit-events?resource_id=' + resource +
        '&actor_id=' + actor)).items;
      const denied = events.filter((event) => event.action === 'download');
      assert.equal(denied.length, 2);
      for (const event of denied) assert.deepEqual(JSON.parse(event.after), { result: 'denied', error: code });
    }
  });

  await t.test('数据库、Prisma 和审计筛选读取同一带偏移的毫秒时刻', async () => {
    const [{ clock, epoch, timezone }] = await db.$queryRaw`
      SELECT CURRENT_TIMESTAMP(3) AS clock, (extract(epoch FROM CURRENT_TIMESTAMP(3)) * 1000)::bigint AS epoch,
             current_setting('TimeZone') AS timezone`;
    assert.equal(timezone, 'UTC');
    assert.equal(clock.getTime(), Number(epoch));

    const offset = '2026-11-25T00:00:00.123+08:00';
    const at = new Date(offset), resource_id = randomUUID(), sqlId = randomUUID();
    await db.$executeRaw`
      INSERT INTO audit_event(id, actor_id, resource_type, resource_id, action, created_at)
      VALUES (${sqlId}::uuid, ${ownerAccount.id}::uuid, 'activity', ${resource_id}::uuid, 'sql_time', ${offset}::timestamptz)`;
    const fromSql = await db.auditEvent.findUniqueOrThrow({ where: { id: sqlId } });
    assert.equal(fromSql.created_at.toISOString(), at.toISOString());
    const fromPrisma = await db.auditEvent.create({ data: {
      actor_id: ownerAccount.id, resource_type: 'activity', resource_id, action: 'prisma_time', created_at: at,
    } });
    const [stored] = await db.$queryRaw`
      SELECT (extract(epoch FROM created_at) * 1000)::bigint AS epoch FROM audit_event WHERE id = ${fromPrisma.id}::uuid`;
    assert.equal(Number(stored.epoch), at.getTime());
    const endpoint = '/admin/audit-events?';
    const range = new URLSearchParams({ resource_id, from: offset, to: at.toISOString() });
    const exact = await teacher.read(endpoint + range);
    assert.equal(exact.total, 2);
    assert.ok(exact.items.every(row => row.created_at === at.toISOString()));
    range.set('from', new Date(at.getTime() + 1).toISOString());
    range.delete('to');
    assert.equal((await teacher.read(endpoint + range)).total, 0);
  });

  await t.test('后台审计按操作者、对象和时间查询，展示脱敏前后值', async () => {
    const page = await teacher.read('/admin/audit-events?actor_id=' + ownerAccount.id +
      '&resource_id=' + rosterExportId + '&page_size=100');
    assert(page.items.some((row) => row.action === 'create'));
    assert(page.items.some((row) => row.action === 'download'));
    for (const row of page.items) {
      assert.equal(row.actor_id, ownerAccount.id);
      assert.equal(row.resource_id, rosterExportId);
      if (row.after) assert.equal(typeof row.after, 'string');
    }
    const from = new Date(Date.now() - 3600000).toISOString();
    const to = new Date(Date.now() + 3600000).toISOString();
    assert.equal((await admin.read('/admin/audit-events?from=' + from + '&to=' + to)).total >= 1, true);
    assert.equal((await alice.request('/admin/audit-events')).status, 403);
    assert.equal((await teacher.request('/admin/audit-events?actor_id=bad')).status, 422);
    assert.equal((await teacher.request('/admin/audit-events?from=bad')).status, 422);

    const resource = await db.exportJob.findUniqueOrThrow({ where: { id: rosterExportId } });
    await db.$transaction((tx) => audit(tx, {
      actor_id: ownerAccount.id, action: 'test_redact', resource_type: 'export', resource_id: resource.id,
      before: { password: 'plain', token: 'secret-token' }, after: { contents: Buffer.from('x').toString('base64'), normal: 'ok' },
    }));
    const redacted = (await teacher.read('/admin/audit-events?resource_id=' + resource.id +
      '&page_size=100')).items.find((row) => row.action === 'test_redact');
    assert.deepEqual(JSON.parse(redacted.before), { password: '[已脱敏]', token: '[已脱敏]' });
    assert.deepEqual(JSON.parse(redacted.after), { contents: '[已脱敏]', normal: 'ok' });
  });
}
