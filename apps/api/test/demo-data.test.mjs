import assert from 'node:assert/strict';
import test from 'node:test';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { issueSession } from '../dist/auth/session.service.js';
import { Database } from '../dist/database.js';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import { prepareTestDatabase } from './prepare-test-database.mjs';

test('三项体验活动保留原日期、办理进度和正式入账来源', async (t) => {
  const name = await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: randomUUID() }, { fullDemo: true });
  const db = new Database();
  try {
    const activities = () => db.activity.findMany({
      orderBy: { activity_code: 'asc' }, include: { revisions: true },
    });
    const rows = await activities();
    assert.deepEqual(rows.map(a => [a.activity_code, a.status, a.revisions[0].content.title]),
      Object.values(demoActivities).map(s => [s.code, s.status, s.title]));
    const [open, pending, completed] = rows;
    const content = open.revisions[0].content;
    assert.ok(Date.parse(content.registration_opens_at) <= Date.now() && Date.now() < Date.parse(content.registration_closes_at));
    assert.equal(pending.published_revision, null);
    const queue = await db.activityReview.findMany({ where: { status: 'pending' } });
    assert.deepEqual(queue.map(r => r.activity_id), [pending.id]);

    const receipt = await db.noticeReceipt.findFirstOrThrow({
      where: { notice: { activity_id: open.id } }, include: { student: true },
    });
    assert.equal(receipt.student.student_no, '0000000004');
    const roster = await db.registration.findMany({ where: { activity_id: open.id } });
    assert.deepEqual(roster.map(r => [r.student_id, r.status]), [[receipt.student_id, 'accepted']]);
    const read = new Date();
    await db.noticeReceipt.update({ where: { notice_id_student_id: {
      notice_id: receipt.notice_id, student_id: receipt.student_id,
    } }, data: { read_at: read, acknowledged_at: read } });

    execFileSync(process.execPath, ['scripts/seed.mjs', '--existing-accounts'], { env: { ...process.env, HY_DEMO_DATABASE: name } });
    assert.deepEqual(await activities(), rows);
    const receipts = await db.noticeReceipt.findMany();
    assert.equal(receipts.length, 1);
    assert.deepEqual(receipts[0].acknowledged_at, read);
    assert.equal(await db.hourImportBatch.count(), 1);
    const ledger = await db.hourRecord.findMany({ include: { student: true, source_batch: { include: { rows: true, source: true } } } });
    assert.equal(ledger.length, 1);
    const [record] = ledger;
    assert.deepEqual([record.activity_id, record.student.student_no, record.status, record.hours.toFixed(1)],
      [completed.id, '0000000001', 'current', '2.0']);
    const batch = record.source_batch;
    assert.equal(batch.status, 'approved');
    assert.notEqual(batch.reviewed_by, batch.submitted_by);
    assert.ok(batch.source.contents.length);
    assert.ok(batch.source.created_at <= batch.created_at && batch.created_at <= batch.submitted_at);
    assert.ok(batch.submitted_at <= batch.reviewed_at);
    assert.deepEqual(record.reviewed_at, batch.reviewed_at);
    assert.deepEqual(batch.rows.map(row => [row.row_number, row.action]), [[2, 'add']]);
  } finally {
    await db.$disconnect();
  }
});

test('空库仅初始化一次，独立测试库明确装载并停服重置', async t => {
  const name = await prepareTestDatabase(t, {}, { trial: true });
  const db = new Database();
  const temporary = 'A1' + randomUUID();
  const init = (username, password = temporary) => {
    const result = promisify(execFile)(process.execPath, ['scripts/init-admin.mjs', username, '本轮管理员']);
    result.child.stdin.end(password);
    return result;
  };
  const trial = (action, target = name) => promisify(execFile)(process.execPath, ['scripts/trial.mjs', action, target]);
  try {
    await assert.rejects(init('first', 'short'), /临时凭证/);
    assert.equal(await db.account.count(), 0);
    const results = await Promise.allSettled([init('first'), init('second')]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    await assert.rejects(init('third'), /空账号库/);
    const admin = await db.account.findFirstOrThrow({ include: { roles: true } });
    assert.equal(await db.account.count(), 1);
    assert.equal(admin.must_change_password, true);
    assert.deepEqual(admin.roles.map(g => [g.role, g.expires_at]), [['tech_admin', null]]);
    const events = await db.auditEvent.findMany();
    assert.deepEqual(events.map(e => [e.actor_id, e.action, e.resource_id]), [[admin.id, 'initialize_tech_admin', admin.id]]);
    assert.ok(!JSON.stringify([events, results]).includes(temporary));
    assert.equal(await db.activity.count(), 0);

    await assert.rejects(trial('load'), /标记/);
    await assert.rejects(db.onModuleInit(), /标记/);
    await db.$executeRawUnsafe("COMMENT ON DATABASE " + name + " IS 'hongyan:trial'");
    await assert.rejects(trial('load', name + '_other'), /标记/);
    await assert.rejects(trial('reset'), /装载记录/);
    assert.throws(() => execFileSync(process.execPath, ['scripts/seed.mjs', '--existing-accounts'],
      { stdio: 'pipe', env: { ...process.env, HY_DEMO_DATABASE: name } }), /本机体验库/);
    assert.equal(await db.account.count(), 1);
    await trial('load');
    await db.onModuleInit();
    assert.equal(db.trial, true);
    await assert.rejects(trial('load'), /已有进度/);
    assert.equal(await db.account.count({ where: { password_hash: null, must_change_password: true } }), 6);
    assert.equal(await db.student.count({ where: { student_no: { startsWith: '99' } } }), 4);
    assert.equal(await db.activity.count(), 3);
    assert.equal(await db.notificationEvent.count({ where: { status: 'failed' } }), 1);
    await db.httpSession.create({ data: issueSession(admin.id).data });
    await db.exportJob.create({ data: { actor_id: admin.id, type: 'admin_students', scope: {} } });
    await db.$queryRaw`SELECT nextval('activity_code_seq')`;
    await assert.rejects(trial('reset', name + '_other'), /标记/);
    await assert.rejects(trial('reset'), /断开其他数据库连接/);
    assert.equal(await db.httpSession.count(), 1);

    // 即使有其他表引用平台账号，也不能级联清空其他表。
    await db.$executeRaw`CREATE TABLE outside_platform (owner_id uuid CONSTRAINT keep_owner REFERENCES account)`;
    await db.$executeRaw`INSERT INTO outside_platform VALUES (${admin.id}::uuid)`;
    await db.$disconnect();
    await assert.rejects(trial('reset'), /0A000|outside_platform/);
    assert.equal(await db.httpSession.count(), 1);
    await db.$executeRaw`ALTER TABLE outside_platform DROP CONSTRAINT keep_owner`;
    await db.$disconnect();
    await trial('reset');
    assert.deepEqual(await db.$queryRaw`SELECT owner_id FROM outside_platform`, [{ owner_id: admin.id }]);
    for (const table of [db.account, db.httpSession, db.auditEvent, db.activity, db.noticeReceipt,
      db.notificationEvent, db.exportJob, db.hourImportFile, db.hourRecord]) assert.equal(await table.count(), 0);
    assert.deepEqual(await db.$queryRaw`SELECT nextval('activity_code_seq') AS n`, [{ n: 10001n }]);

    // 最后一名模拟人员与管理员同名，前面已插入的账号也必须回滚。
    await init('trial.dual');
    await assert.rejects(trial('load'), /P2002/);
    assert.equal(await db.account.count(), 1);
    assert.equal(await db.student.count(), 0);
  } finally {
    await db.$disconnect();
  }
});
