import test from 'node:test';
import assert from 'node:assert/strict';
import { registrationItemLabel } from '@hongyan/contracts/activity';
import { randomUUID } from 'node:crypto';
import { createApp } from '../dist/app.js';
import { Database } from '../dist/database.js';
import { canDecide, canRecruit } from '../dist/registrations/registration.js';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { browser } from './api-client.mjs';
import { prepareTestDatabase, revokeWhileBlocked } from './prepare-test-database.mjs';

test('报名项按北京时间合并同日日期，并区分跨日和全天', () => {
  const role = '读者服务岗';
  const label = (starts_at, ends_at) => registrationItemLabel({ role, starts_at, ends_at });
  assert.equal(registrationItemLabel({ role }), role);
  assert.equal(label('2026-12-04T23:00:00Z', '2026-12-05T02:00:00Z'), role + ' · 2026-12-05 07:00–10:00');
  assert.equal(label('2026-12-05T15:00:00Z', '2026-12-05T16:00:00Z'), role + ' · 2026-12-05 23:00 至 2026-12-06 00:00');
  assert.equal(label('2026-12-04T16:00:00Z', '2026-12-05T16:00:00Z'), role + ' · 2026-12-05 全天');
  assert.equal(label('2026-12-04T16:00:30Z', '2026-12-05T16:00:30Z'), role + ' · 2026-12-05 00:00 至 2026-12-06 00:00');
});

test('按日期与精确时段的退出、录取和恢复边界', () => {
  const dated = {
    schedule: {
      schedule_type: 'date_range',
      duration_start_date: '2026-11-24',
      duration_end_date: '2026-11-25',
    },
  };
  for (const [exit, boundary] of [
    [true, '2026-11-24'],
    [false, '2026-11-26'],
  ]) {
    const cutoff = Date.parse(boundary + 'T00:00:00+08:00');
    assert.ok(canRecruit(dated, exit, new Date(cutoff - 1)));
    assert.equal(canRecruit(dated, exit, new Date(cutoff)), false);
  }
  const start = '2026-11-25T13:00:00+08:00';
  const exact = {
    schedule: {
      schedule_type: 'custom',
      slots: [{ starts_at: start, ends_at: '2026-11-25T17:00:00+08:00' }],
    },
  };
  for (const exit of [false, true]) {
    assert.ok(canRecruit(exact, exit, new Date(Date.parse(start) - 1)));
    assert.equal(canRecruit(exact, exit, new Date(start)), false);
  }
});

test('招募写入、最后一席竞争及通知回执使用独立库', async (t) => {
  process.env.NOTICE_WORKER = 'off';
  let app;
  t.after(() => app?.close());
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: randomUUID() });
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  const db = app.get(Database),
    worker = app.get(NoticeWorker);
  const base = (await app.getUrl()) + '/api/v1';
  const users = Array.from({ length: 4 }, () => browser(base));
  const [alice, owner, bob, helper] = users;
  await Promise.all(
    users.map((u, i) =>
      u.signIn(String(i + 1).padStart(10, '0'), String(i + 1).padStart(6, '0'), randomUUID()),
    ),
  );
  const activity = await db.activity.findUniqueOrThrow({
    where: { activity_code: 'P2026-0001' },
    include: { revisions: true },
  });
  const id = activity.id,
    content = { ...activity.revisions[0].content, waitlist_capacity: 105 };
  const revision = { activity_id_revision: { activity_id: id, revision: 1 } };
  await db.activityRevision.update({ where: revision, data: {content} });
  const created_by = activity.revisions[0].created_by;
  const published = (activity_code, config = content) => db.activity.create({ data: {
    activity_code, status: 'published', working_revision: 1, published_revision: 1,
    members: { create: { account_id: created_by, member_role: 'owner' } },
    revisions: { create: { revision: 1, revision_state: 'approved', content: config, created_by } },
  } });
  const registration = (r) => db.registration.findUniqueOrThrow({ where: { id: r.id } });
  const accepted = () => db.registration.count({ where: { activity_id: id, status: 'accepted' } });
  const success = (r, status = 200) => {
    assert.equal(r.status, status, JSON.stringify(r));
    return r.data;
  };
  const write = (u, path, body, key) => u.write('POST', path, body, key);
  const apply = (u) => write(u, '/activities/' + id + '/registrations', {});
  const items = (rows) => rows.map((r) => ({ registration_id: r.id, expected_version: r.version }));
  const bulk = (rows, decision, who = owner, key) =>
    write(
      who,
      '/organizer/activities/' + id + '/registration-decisions',
      { items: items(rows), decision },
      key,
    );
  const request = (u, kind, r, key) =>
    write(u, '/me/' + kind + '-requests', {
      registration_id: r.id,
      expected_registration_version: r.version,
      reason: '时间调整',
    }, key);
  const finish = (u, kind, q, decision, key) =>
    write(
      u,
      '/organizer/' + kind + '-requests/' + q.id + '/decision',
      { expected_version: q.version, decision, reason: '已核实' },
      key,
    );
  const withdraw = (u, kind, q) =>
    write(u, '/me/' + kind + '-requests/' + q.id + '/withdraw', { expected_version: q.version });
  const counts = () =>
    Promise.all([
      db.registrationHistory.count(),
      db.notificationEvent.count(),
    ]);
  const mineSchedule = async () => {
    const { starts_at, ends_at } = content.schedule;
    const params = new URLSearchParams({ scope: 'mine', from: starts_at, to: ends_at });
    return success(await alice.request('/timeline?' + params)).items.some((a) => a.activity_id === id);
  };
  let a = success(await apply(alice), 201).items[0],
    b = success(await apply(bob), 201).items[0];
  const originalId = a.id;
  const helperStudent = await db.student.findUniqueOrThrow({ where: { student_no: '0000000004' } });
  const gathering = { title: '集合', body: '南门', notice_kind: 'gathering', requires_ack: true, recipient_mode: 'accepted' };
  const source = success(await write(owner, '/organizer/activities/' + id + '/notices', gathering), 201);
  assert.equal(source.recipient_count, 1);
  await t.test('本人撤回、窗口内原 ID 重提及关闭窗口后批量办理', async () => {
    const url = '/me/registrations/' + a.id + '/withdraw';
    assert.equal((await write(bob, url, { expected_version: a.version })).status, 404);
    assert.equal(success(await write(alice, url, { expected_version: a.version })).status, 'withdrawn');
    a = success(await apply(alice), 201).items[0];
    assert.equal(a.id, originalId);
    await db.activityRevision.update({
      where: revision,
      data: {
        content: {
          ...content,
          capacity: 2,
          registration_closes_at: new Date(Date.now() - 1000).toISOString(),
        },
      },
    });
    assert.equal((await apply(alice)).code, 'registration_closed');
    const before = await counts();
    assert.equal((await bulk([], 'accepted')).status, 422);
    assert.equal((await bulk([a, a], 'accepted')).status, 422);
    assert.equal((await bulk(Array(101).fill(a), 'accepted')).status, 422);
    const stale = await bulk([a, { ...b, version: b.version + 1 }], 'accepted');
    assert.equal(stale.details[0].resource_id, b.id);
    assert.equal((await bulk([a, b], 'accepted')).code, 'capacity_conflict');
    assert.deepEqual(await counts(), before);
    const key = randomUUID();
    const decision = await bulk([a, b], 'rejected', owner, key);
    assert.equal(success(decision).affected_count, 2);
    assert.deepEqual(await bulk([a, b], 'rejected', owner, key), decision);
    await worker.drain();
    [a, b] = success(await bulk(await Promise.all([registration(a), registration(b)]), 'waitlisted')).items;
    // 候补进入退避时先完成补录，迟到重试必须以报名版本判定。
    const delayed = await db.notificationEvent.findUniqueOrThrow({
      where: { event_key: `registration_decision:${a.id}:${a.version}` },
    });
    await db.notificationEvent.update({ where: { id: delayed.id }, data: { next_retry_at: new Date(Date.now() + 60_000) } });
    a = success(await bulk([a], 'accepted')).items[0];
    assert.equal((await bulk([a], 'rejected')).code, 'invalid_state');
    await worker.drain();
    await worker.drain(new Date(Date.now() + 61_000));
    assert.equal((await db.notificationEvent.findUniqueOrThrow({ where: { id: delayed.id } })).status, 'superseded');
    assert.equal(await db.notice.count({ where: { source_event_id: delayed.id } }), 0);
    for (const [u, expected] of [
      [alice, '已被录取'],
      [bob, '进入候补'],
    ]) {
      const rows = success(await u.request('/me/notices?notice_kind=result')).items;
      assert.ok(rows.some((n) => n.body.includes(expected)));
      assert.ok(rows.some((n) => n.body.includes('未被录取') && !n.is_current));
      assert.equal(rows.filter(n => n.is_current).length, 1);
    }
  });
  await t.test('整批报名撤回后只可成功重新报名一次，失败和并发重试不多计', async () => {
    const open = await published('RECRUIT-REAPPLY-LIMIT');
    const url = '/activities/' + open.id;
    const signup = (key, body = {}) => write(alice, url + '/registrations', body, key);
    const initial = success(await signup(), 201).items[0];
    const mine = async () => success(await alice.request('/me/registrations?id=' + initial.id)).items[0];
    const retract = row => write(alice, '/me/registrations/' + row.id + '/withdraw', { expected_version: row.version });
    assert.equal(initial.reapplication_used, false);
    success(await retract(initial));
    assert.equal((await signup(randomUUID(), { published_revision: 9 })).code, 'version_conflict');
    assert.equal((await mine()).reapplication_status, 'open');
    const key = randomUUID();
    const [one, replay, concurrent] = await Promise.all([signup(key), signup(key), signup()]);
    const resumed = success(one, 201).items[0];
    assert.deepEqual(one, replay);
    assert.equal(success(concurrent, 201).items[0].version, resumed.version);
    assert.equal(resumed.id, initial.id);
    assert.equal(resumed.reapplication_used, true);
    assert.equal((await mine()).can_withdraw, true);
    success(await retract(resumed));
    assert.deepEqual(await signup(key), one);
    const again = await signup();
    assert.equal(again.status, 409);
    assert.match(again.message, /重新报名机会已用完/);
    const row = await mine();
    assert.equal(row.status, 'withdrawn');
    assert.equal(row.reapplication_status, 'limit_reached');
    assert.equal(success(await alice.request(url)).my_registrations[0].reapplication_used, true);
    assert.equal(await db.registrationHistory.count({ where: { registration_id: row.id, status: 'submitted' } }), 2);
  });
  await t.test('退出申请可撤回、驳回，批准退出仅释放一次', async () => {
    let q = success(await request(alice, 'exit', a), 201);
    assert.equal(await accepted(), 2);
    assert.equal(await mineSchedule(), true);
    assert.equal((await request(alice, 'exit', a)).status, 409);
    assert.equal((await withdraw(bob, 'exit', q)).status, 404);
    success(await withdraw(alice, 'exit', q));
    assert.equal((await finish(owner, 'exit', q, 'approved')).status, 409);
    q = success(await request(alice, 'exit', a), 201);
    success(await finish(owner, 'exit', q, 'rejected'));
    assert.equal(await accepted(), 2);
    q = success(await request(alice, 'exit', a), 201);
    const key = randomUUID();
    const decision = await finish(owner, 'exit', q, 'approved', key);
    success(decision);
    assert.deepEqual(await finish(owner, 'exit', q, 'approved', key), decision);
    a = await registration(a);
    assert.equal(a.status, 'exited');
    assert.equal(await accepted(), 1);
    assert.equal(await mineSchedule(), false);
    const mine = success(await alice.request('/me/registrations?id=' + a.id)).items[0];
    assert.equal(mine.can_request_restoration, true);
    assert.equal(mine.restoration_request_used, false);
  });
  await t.test('两负责人竞争最后一席，恢复仅跟进新的同版本回执', async () => {
    const q = success(await request(alice, 'restoration', a), 201);
    const [promotion, restoration] = await Promise.all([
      bulk([b], 'accepted'),
      finish(helper, 'restoration', q, 'approved'),
    ]);
    assert.deepEqual([promotion.status, restoration.status].sort(), [200, 409]);
    assert.equal(await accepted(), 2);
    if (promotion.status === 200) {
      assert.equal(restoration.code, 'capacity_conflict');
      assert.equal((await db.exitRequest.findUniqueOrThrow({ where: { id: q.id } })).status, 'pending');
      const exit = success(await request(bob, 'exit', await registration(b)), 201);
      success(await finish(owner, 'exit', exit, 'approved'));
      success(await finish(helper, 'restoration', q, 'approved'));
    } else assert.equal(promotion.code, 'capacity_conflict');
    a = await registration(a);
    assert.equal(a.id, originalId);
    assert.equal(a.status, 'accepted');
    assert.equal(await mineSchedule(), true);
    await worker.drain();
    const inbox = (suffix) => alice.request('/me/notices?notice_kind=gathering' + suffix);
    const all = success(await inbox('')).items;
    assert.equal(all.length, 2);
    const current = success(await inbox('&unacknowledged_only=true')).items;
    assert.equal(current.length, 1);
    assert.ok(all.every((n) => n.source_notice_id === source.id && n.information_version === source.information_version));
    assert.equal(await db.noticeReceipt.count({ where: { notice_id: source.id } }), 1);
    const event = await db.notice.findUniqueOrThrow({ where: { id: current[0].id } });
    await db.notificationEvent.update({ where: { id: event.source_event_id }, data: { status: 'pending' } });
    await worker.drain();
    assert.equal(success(await inbox('')).total, 2);
    assert.ok(
      success(await alice.request('/me/notices?notice_kind=result&page_size=100')).items.some((n) =>
        n.body.includes('恢复申请已批准'),
      ),
    );
  });
  await t.test('恢复申请按原报名限一次，并发、重放、撤回、驳回及再次退出均不增加次数', async () => {
    const quotaActivity = await published('RECRUIT-RESTORE-LIMIT');
    for (const [client, studentId, outcome] of [
      [alice, a.student_id, 'withdrawn'], [bob, b.student_id, 'rejected'], [helper, helperStudent.id, 'approved'],
    ]) {
      let row = await db.registration.create({ data: { activity_id: quotaActivity.id, student_id: studentId, status: 'exited' } });
      const mine = async () => success(await client.request('/me/registrations?id=' + row.id)).items[0];
      assert.equal((await mine()).can_request_restoration, true);
      assert.equal((await request(client, 'restoration', { ...row, version: row.version + 1 })).code, 'version_conflict');
      const keys = [randomUUID(), randomUUID()];
      const attempts = await Promise.all(keys.map(key => request(client, 'restoration', row, key)));
      assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409]);
      const index = attempts.findIndex(r => r.status === 201);
      const saved = attempts[index];
      const pending = await mine();
      assert.equal(pending.restoration_request_used, true);
      assert.equal(pending.can_request_restoration, false);
      assert.equal(pending.pending_restoration_request_id, saved.data.id);
      if (outcome === 'withdrawn') success(await withdraw(client, 'restoration', saved.data));
      else success(await finish(owner, 'restoration', saved.data, outcome));
      assert.deepEqual(await request(client, 'restoration', row, keys[index]), saved);
      if (outcome === 'approved') {
        const exit = success(await request(client, 'exit', await registration(row)), 201);
        success(await finish(owner, 'exit', exit, 'approved'));
      }
      row = await registration(row);
      assert.equal(row.status, 'exited');
      const repeated = await request(client, 'restoration', row);
      assert.equal(repeated.status, 409);
      assert.equal(repeated.code, 'invalid_state');
      assert.match(repeated.message, /已使用唯一一次恢复申请机会/);
      const detail = await mine();
      assert.equal(detail.can_request_restoration, false);
      assert.equal(detail.pending_restoration_request_id, undefined);
      assert.equal(detail.restoration_request_used, true);
      assert.equal(await db.exitRequest.count({ where: { registration_id: row.id, kind: 'restoration' } }), 1);
    }
  });
  await t.test('百人批量处理在停用一人时整批回滚，启用后只生效一次', async () => {
    const accounts = Array.from({ length: 100 }, (_, index) => ({
      id: randomUUID(),
      username: String(8100000000 + index),
      display_name: '独立库学生' + index,
      password_hash: 'fixture',
    }));
    await db.account.createMany({ data: accounts });
    const students = accounts.map((r) => ({ id: randomUUID(), student_no: r.username, account_id: r.id }));
    await db.student.createMany({ data: students });
    const records = students.map((r) => ({
      id: randomUUID(),
      version: 1,
      status: 'submitted',
      student_id: r.id,
      activity_id: id,
    }));
    await db.registration.createMany({ data: records });
    const submitted = await db.registration.findMany({ where: { id: { in: records.map(row => row.id) } } });
    await db.registrationHistory.createMany({ data: submitted.map(row => ({
      registration_id: row.id, version: row.version, status: row.status,
      submitted_at: row.submitted_at, changed_at: row.submitted_at,
    })) });
    const last = accounts.at(-1);
    await db.account.update({ where: { id: last.id }, data: { active: false } });
    const before = await counts();
    const failure = await bulk(records, 'waitlisted');
    assert.equal(failure.status, 409);
    assert.equal(failure.details[0].resource_id, records.at(-1).id);
    assert.deepEqual(await counts(), before);
    await db.account.update({ where: { id: last.id }, data: { active: true } });
    const key = randomUUID();
    const result = await bulk(records, 'waitlisted', owner, key);
    assert.equal(success(result).affected_count, 100);
    assert.deepEqual(await bulk(records, 'waitlisted', owner, key), result);
    assert.deepEqual(
      await counts(),
      before.map(n => n + 100),
    );
    await worker.drain();
    await worker.drain();
  });
  const helperRegistration = () => db.registration.findFirstOrThrow({ where: { student_id: helperStudent.id, activity_id: id } });
  await t.test('按日活动开始后可审批既有退出，当天可恢复，精确活动最后时段开始后禁止恢复', async () => {
    const q = success(await request(helper, 'exit', await helperRegistration()), 201);
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const dateSchedule = {
      schedule_type: 'date_range',
      duration_start_date: today,
      duration_end_date: today,
    };
    const setSchedule = (schedule) =>
      db.activityRevision.update({ where: revision, data: { content: { ...content, schedule } } });
    await setSchedule(dateSchedule);
    success(await finish(owner, 'exit', q, 'approved'));
    const restoration = success(await request(helper, 'restoration', await helperRegistration()), 201);
    await setSchedule({
      schedule_type: 'continuous',
      starts_at: new Date(Date.now() - 1000).toISOString(),
      ends_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    assert.equal((await finish(owner, 'restoration', restoration, 'approved')).code, 'invalid_state');
    await setSchedule(dateSchedule);
    success(await finish(owner, 'restoration', restoration, 'approved'));
    assert.equal((await request(helper, 'exit', await helperRegistration())).code, 'invalid_state');
    await setSchedule(content.schedule);
  });
  await t.test('活动终态在同一事务取消申请，成员被移出后旧窗口提交失败', async () => {
    const submitted = success(await apply(owner), 201).items[0];
    const ownRegistration = async () => success(await owner.request('/me/registrations?id=' + submitted.id)).items[0];
    const restored = await helperRegistration();
    const supplement = await db.notificationEvent.findUniqueOrThrow({
      where: { event_key: `gathering:${restored.id}:${restored.version}:${source.id}` },
    });
    assert.equal(supplement.status, 'pending');
    const q = success(await request(alice, 'exit', a), 201);
    // 给另一名已退出学生预置待恢复申请，与退出申请一起验证同事务收尾。
    await db.registration.update({ where: { id: b.id }, data: { status: 'exited' } });
    const restore = success(await request(bob, 'restoration', await registration(b)), 201);
    success(await helper.request('/organizer/activities/' + id + '/exit-requests'));
    await db.activityMember.deleteMany({ where: { activity_id: id, account_id: helperStudent.account_id } });
    assert.equal((await finish(helper, 'exit', q, 'approved')).status, 404);
    for (const status of ['cancelled', 'completed']) {
      await assert.rejects(
        db.$transaction(async (tx) => {
          await tx.activity.update({ where: { id }, data: { status } });
          assert.equal((await tx.exitRequest.findUniqueOrThrow({ where: { id: q.id } })).status, 'cancelled');
          assert.equal(
            (await tx.exitRequest.findUniqueOrThrow({ where: { id: restore.id } })).status,
            'cancelled',
          );
          throw new Error('rollback');
        }),
        /rollback/,
      );
      assert.equal((await db.exitRequest.findUniqueOrThrow({ where: { id: q.id } })).status, 'pending');
    }
    const managePath = '/organizer/activities/' + id;
    const current = success(await owner.request(managePath)).activity;
    success(await write(owner, managePath + '/cancel', { expected_version: current.version, reason: '校区活动取消' }));
    assert.equal(success(await owner.request(managePath)).cancellation_reason, '校区活动取消');
    assert.equal((await finish(owner, 'exit', q, 'approved')).status, 409);
    await worker.drain();
    assert.equal(await db.notice.count({ where: { source_event_id: supplement.id } }), 0);
    assert.equal((await db.notificationEvent.findUniqueOrThrow({ where: { id: supplement.id } })).status, 'superseded');
    assert.equal((await ownRegistration()).can_withdraw, false);
    assert.equal((await write(owner, '/me/registrations/' + submitted.id + '/withdraw', { expected_version: submitted.version })).code, 'invalid_state');
    const results = success(await alice.request('/me/notices?notice_kind=result&page_size=100'));
    assert.ok(results.items.some((n) => n.body.includes('因活动取消或结束已取消')));
  });
  await t.test('活动取消与恢复批准争用同一活动锁，迟到集合补发作废', async () => {
    const next = await published('RECRUIT-CANCEL');
    success(await write(owner, '/organizer/activities/' + next.id + '/notices', gathering), 201);
    const form = success(await write(alice, '/activities/' + next.id + '/registrations', {}), 201).items[0];
    success(await write(owner, '/organizer/registrations/' + form.id + '/decision', { decision: 'accepted', expected_version: form.version }));
    const exited = await db.registration.create({ data: { activity_id: next.id, student_id: b.student_id, status: 'exited' } });
    const pending = success(await request(bob, 'restoration', exited), 201);
    const waitlisted = await db.registration.create({ data: { activity_id: next.id, student_id: helperStudent.id, status: 'waitlisted' } });
    const additional = await db.registration.create({ data: { activity_id: next.id, student_id: b.student_id, item_id: randomUUID(), status: 'withdrawn' } });
    const [cancelled, approval, promotion] = await Promise.all([
      write(owner, '/organizer/activities/' + next.id + '/cancel', { expected_version: next.version, reason: '服务点关闭' }),
      finish(owner, 'restoration', pending, 'approved'),
      write(owner, '/organizer/registrations/' + waitlisted.id + '/decision', { expected_version: waitlisted.version, decision: 'accepted' }),
    ]);
    assert.equal(cancelled.status, 200);
    assert.ok([200, 409].includes(promotion.status));
    assert.equal((await registration(waitlisted)).status, promotion.status === 200 ? 'accepted' : 'waitlisted');
    const event = await db.notificationEvent.findUniqueOrThrow({ where: { event_key: 'activity_cancelled:' + next.id } });
    assert.equal(event.resource_id, next.id);
    assert.equal(event.payload.actor_id, created_by);
    assert.equal(event.payload.activity_title, content.title);
    const ids = [form.student_id, additional.student_id, helperStudent.id].sort();
    assert.deepEqual([...event.payload.recipient_student_ids].sort(), ids);
    assert.equal((await alice.request('/activities/' + next.id)).data.status, 'cancelled');
    const visible = success(await alice.request('/me/appeal-activities?status=cancelled'));
    assert.ok(visible.items.some(item => item.id === next.id));
    success(await write(alice, '/me/appeals', { target_type: 'missing_hours', activity_id: next.id,
      service_date: new Date(Date.now() - 86400000).toISOString().slice(0, 10), description: '核对取消前已完成的服务' }), 201);
    assert.ok([200, 409].includes(approval.status));
    const won = approval.status === 200;
    assert.equal((await registration(exited)).status, won ? 'accepted' : 'exited');
    assert.equal((await db.exitRequest.findUniqueOrThrow({ where: { id: pending.id } })).status, won ? 'approved' : 'cancelled');
    await worker.drain();
    const events = await db.notificationEvent.findMany({ where: { activity_id: next.id, event_type: 'gathering_supplement' } });
    assert.equal(events.length, 1 + Number(won) + Number(promotion.status === 200));
    assert.ok(events.every(e => e.status === 'superseded'));
    assert.equal(success(await alice.request('/me/notices?notice_kind=gathering&activity_id=' + next.id)).total, 0);
    const [decision] = success(await alice.request('/me/notices?notice_kind=result&activity_id=' + next.id)).items;
    assert.match(decision.body, /已被录取.*活动已取消/);
    assert.doesNotMatch(decision.body, /按时参加活动/);
    assert.equal(decision.requires_ack, true);
    const results = success(await bob.request('/me/notices?notice_kind=result&activity_id=' + next.id));
    assert.equal(results.total, 1);
    assert.match(results.items[0].body, won ? /已批准/ : /已取消/);
  });

  await t.test('分项报名共用答卷，旧版本可筛选，逐项退出，名单实时通知', async () => {
    const role = randomUUID(), second = randomUUID(), later = randomUUID(), general = randomUUID();
    const single = randomUUID(), multiple = randomUUID(), fill = randomUUID();
    const opt = { id: randomUUID(), label: '培训已完成' }, other = { id: randomUUID(), label: '需要培训' };
    const questions = [
      {id:single,type:'single',title:'培训',required:true,options:[opt,other]},
      {id:multiple,type:'multiple',title:'技能',required:true,options:[opt,other]},
      {id:fill,type:'text',title:'说明',required:true},
    ];
    const answers = [
      {question_id:single,option_ids:[opt.id]}, {question_id:multiple,option_ids:[opt.id,other.id]},
      {question_id:fill,text:'可协助讲解'},
    ];
    const {starts_at,ends_at} = content.schedule;
    const items = [
      {id:general,role:'引导',capacity:1,waitlist_capacity:0},
      {id:role,role:'引导',starts_at,ends_at,capacity:1,waitlist_capacity:1},
      {id:second,role:'讲解',starts_at,ends_at,capacity:1,waitlist_capacity:0},
      {id:later,role:'引导',starts_at:ends_at,ends_at:new Date(Date.parse(ends_at)+3600000).toISOString(),capacity:1,waitlist_capacity:1},
    ];
    const config = {...content,capacity:4,waitlist_capacity:2,registration_mode:'batch',questions,registration_items:items};
    const batch = await published('RECRUIT-SURVEY', config);
    const path = '/activities/' + batch.id;
    const detail = async u => success(await u.request(path));
    const version = (await detail(alice)).questionnaire_version;
    let revision = 1;
    const submit = (u, item_ids, extras, key) => write(u,path+'/registrations',{published_revision:revision,questionnaire_version:version,item_ids,...extras},key);
    const setConfig = async (n, update) => {
      await db.activityRevision.create({data:{activity_id:batch.id,revision:n,revision_state:'approved',content:update,created_by}});
      await db.activity.update({where:{id:batch.id},data:{published_revision:n,working_revision:n}});
      revision = n;
    };
    assert.equal((await submit(alice,[role],{})).status,422);
    assert.equal((await submit(alice,[role,second],{answers})).status,422);
    assert.equal((await submit(alice,[role,general],{answers})).status,422);
    assert.equal((await submit(alice,[role,later],{answers})).status,422);
    assert.equal((await submit(alice,[role],{questionnaire_version:'obsolete',answers})).status,409);
    config.allow_multiple_roles = true; config.allow_multiple_slots = true;
    // Reusing an unclaimed item ID for different work must invalidate an open student form.
    config.registration_items[0] = {...config.registration_items[0], role:'服务台'};
    await setConfig(2,config);
    assert.equal((await submit(alice,[general],{published_revision:1,answers})).code, 'version_conflict');
    assert.equal((await write(alice,path+'/registrations',{item_ids:[general],questionnaire_version:version,answers})).status,422);
    assert.equal(await db.registration.count({where:{activity_id:batch.id}}),0);

    const controller = new AbortController();
    try {
      const reader = (await owner.raw('/organizer'+path+'/registration-events?scope=managed',{signal:controller.signal})).body.getReader();
      let chunk = '';
      const until = async regex => {
        while (!regex.test(chunk)) {
          const next = await reader.read();
          assert.equal(next.done,false);
          chunk += new TextDecoder().decode(next.value);
        }
      };
      const timeout = setTimeout(()=>controller.abort(),5000);
      try {
        await until(/connected/);
        const key = randomUUID(), response = await submit(alice,[role,second],{answers},key);
        const result = success(response,201);
        assert.deepEqual(result.items.map(r=>r.item_id),[role,second]);
        assert.deepEqual(result.items[0].answers,result.items[1].answers);
        assert.deepEqual(await submit(alice,[role,second],{answers},key),response);
        await until(/changed/);
      } finally {clearTimeout(timeout);}
    } finally {controller.abort();}
    const supplemental = success(await submit(alice,[later],{}),201).items[0];
    assert.equal(supplemental.answers.find(a=>a.question_id===fill).text,'可协助讲解');
    assert.equal(await db.questionnaireResponse.count({where:{activity_id:batch.id}}),1);
    const filters = encodeURIComponent(JSON.stringify([{question_id:single,option_id:opt.id},{question_id:fill,answer_text:'协助'}]));
    const roster = async query => success(await owner.request('/organizer'+path+'/registrations?scope=managed&'+query));
    const all = await roster('answer_filters='+filters);
    assert.equal(all.total,3);
    assert.equal(all.unique_student_count,1);
    assert.equal((await roster('answer_filters='+filters+'&item_id='+second)).total,1);
    const revised = questions.map(q=>q.id===single?{...q,title:'新培训题',options:[{...opt,label:'完成新培训'},other]}:q);
    await setConfig(3,{...config,questions:revised});
    const newVersion = (await detail(bob)).questionnaire_version;
    assert.notEqual(newVersion,version);
    assert.equal((await submit(bob,[role],{answers})).status,409);
    const bRow = success(await submit(bob,[role],{answers,questionnaire_version:newVersion}),201).items[0];
    assert.equal(bRow.answers[0].labels[0],'完成新培训');
    const unfiltered = await roster('');
    assert.equal(unfiltered.status_counts.submitted,4);
    assert.equal(unfiltered.unique_student_count,2);
    const oneItem = await roster('item_id='+role+'&status=submitted');
    assert.equal(oneItem.status_counts.submitted,2);
    assert.equal(oneItem.unique_student_count,2);
    assert.deepEqual(oneItem.item_availability,unfiltered.item_availability);
    const changed = await roster('item_id='+role+'&answer_filters='+filters);
    assert.equal(changed.items.find(r=>r.id!==bRow.id).answers[0].title,'培训');
    const slim = await roster('item_id='+role+'&answer_filters='+filters+'&include_question_versions=false');
    const { question_versions, ...withoutDefinitions } = changed;
    assert.deepEqual(slim, withoutDefinitions);
    assert.equal(question_versions.length,2);
    assert.deepEqual(changed.question_versions.map(q=>[q.questionnaire_version,q.is_current]),[[newVersion,true],[version,false]]);
    const byVersion = v => encodeURIComponent(JSON.stringify([{questionnaire_version:v,question_id:single,option_id:opt.id}]));
    assert.deepEqual((await roster('item_id='+role+'&answer_filters='+byVersion(newVersion))).items.map(r=>r.id),[bRow.id]);
    assert.equal((await roster('item_id='+role+'&answer_filters='+byVersion(version))).items[0].answers[0].labels[0],'培训已完成');
    const reapplyId = supplemental.id;
    success(await write(alice,'/me/registrations/'+reapplyId+'/withdraw',{expected_version:supplemental.version}));
    const updatedAnswers = [{question_id:single,option_ids:[other.id]},answers[1],{question_id:fill,text:'可协助摄影'}];
    const updated = success(await submit(alice,[later],{answers:updatedAnswers,questionnaire_version:newVersion}),201).items[0];
    assert.equal(updated.id,reapplyId);
    assert.equal(updated.answer_history[0].questionnaire_version,version);
    assert.equal(updated.answer_history[0].answers[0].labels[0],'培训已完成');
    assert.equal((await roster('answer_filters='+filters+'&item_id='+later)).total,1);
    const incompatible = encodeURIComponent(JSON.stringify([{question_id:single,option_id:other.id},{question_id:fill,answer_text:'讲解'}]));
    assert.equal((await roster('answer_filters='+incompatible+'&item_id='+later)).total,0);
    const myList = await alice.request('/me/registrations');
    assert.ok(myList.data.items.some(r=>r.id===reapplyId));
    assert.ok(myList.data.items.every(r=>!Object.hasOwn(r,'answers') && !Object.hasOwn(r,'answer_history')));
    const [myDetail] = success(await alice.request('/me/registrations?id='+reapplyId)).items;
    assert.deepEqual(myDetail.answers,updated.answers);
    assert.deepEqual(myDetail.answer_history,updated.answer_history);
    assert.deepEqual(await roster('item_id='+role.toUpperCase()), await roster('item_id='+role));
    for (const [actor, url] of [[alice,'/activities'],[alice,path],[alice,'/me/participations'],[alice,'/me/registrations?id='+reapplyId],[owner,'/organizer'+path+'/registrations?scope=managed']]) {
      const result = await actor.raw(url);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      await result.body.cancel();
    }
    const aliceRows = (await detail(alice)).my_registrations;
    const picked = aliceRows.filter(r=>[role,second].includes(r.item_id));
    const acceptedRows = success(await write(owner,'/organizer'+path+'/registration-decisions',{
      decision:'accepted',items:picked.map(r=>({registration_id:r.id,expected_version:r.version})),
    })).items;
    const participation = async query => success(await alice.request('/me/participations?' + query));
    const grouped = await participation('q=RECRUIT-SURVEY&status=accepted&page_size=1');
    assert.equal(grouped.total, 1);
    assert.equal(grouped.items[0].activity_id, batch.id);
    const mine = grouped.items[0].registrations;
    assert.deepEqual(mine.map(r => r.status).sort(), ['accepted', 'accepted', 'submitted']);
    assert.ok(mine.every(r => r.student_id === updated.student_id && !r.answers && !r.answer_history));
    assert.equal(grouped.items[0].group_join_instructions, undefined);
    assert.deepEqual((await participation('q=RECRUIT-SURVEY&status=submitted')).items, grouped.items);
    const ids = await db.registration.findMany({ where: { student_id: updated.student_id }, distinct: ['activity_id'],
      select: { activity_id: true }, orderBy: { activity: { activity_code: 'asc' } } });
    assert.ok(ids.length > 1);
    const pages = await Promise.all(ids.map((_, i) => participation('page_size=1&page=' + (i + 1))));
    assert.ok(pages.every(p => p.total === ids.length));
    assert.deepEqual(pages.flatMap(p => p.items.map(a => a.activity_id)), ids.map(r => r.activity_id));
    assert.equal((await participation('page_size=1&page=' + (ids.length + 1))).items.length, 0);
    assert.equal((await alice.request('/me/participations?status=invalid')).status, 422);
    const batchSource = success(await write(owner, '/organizer' + path + '/notices', gathering), 201);
    assert.equal(batchSource.recipient_count, 1);
    const pendingGathering = async () => success(await alice.request('/me/notices?activity_id=' + batch.id +
      '&notice_kind=gathering&unacknowledged_only=true')).items;
    const quit = success(await request(alice,'exit',acceptedRows[0]),201);
    assert.equal(success(await alice.request('/me/exit-requests?registration_id='+acceptedRows[1].id)).total,0);
    success(await finish(owner,'exit',quit,'approved'));
    // 同一活动同时读取，已录取、待处理和未报名者只收到本人的投影。
    const simultaneous = await Promise.all([alice, bob, helper].map(client => client.request(path)));
    assert.equal(new Set(simultaneous.map(r => r.request_id)).size, 3);
    const [afterExit, pending, visitor] = simultaneous.map(r => success(r));
    assert.deepEqual(pending.my_registrations, [bRow]);
    assert.deepEqual(visitor.my_registrations, []);
    assert.equal(pending.group_join_instructions, undefined);
    assert.equal(visitor.group_join_instructions, undefined);
    assert.equal(afterExit.my_registrations.find(r=>r.id===acceptedRows[1].id).status,'accepted');
    assert.ok(!Object.hasOwn(afterExit, 'my_registration_status'));
    assert.ok(afterExit.group_join_instructions);
    assert.deepEqual((await pendingGathering()).map(row => row.id), [batchSource.id]);
    const lastExit = success(await request(alice, 'exit', acceptedRows[1]), 201);
    success(await finish(owner, 'exit', lastExit, 'approved'));
    assert.equal((await pendingGathering()).length, 0);
    const restore = success(await request(alice, 'restoration', await registration(acceptedRows[1])), 201);
    success(await finish(owner, 'restoration', restore, 'approved'));
    await worker.drain();
    const [supplement] = await pendingGathering();
    assert.equal(supplement.source_notice_id, batchSource.id);
    assert.equal(supplement.information_version, batchSource.information_version);
    const receiptPath = '/organizer/notices/' + batchSource.id + '/receipts';
    const pendingReceipt = success(await owner.request(receiptPath + '?follow_up_only=true'));
    assert.deepEqual(pendingReceipt.items.map(row => row.notice_id), [supplement.id]);
    assert.deepEqual(success(await owner.request(receiptPath)).items.map(row => row.notice_id), [batchSource.id]);
    const confirmed = success(await write(alice, '/me/notices/' + supplement.id + '/ack'));
    assert.equal(success(await owner.request(receiptPath + '?follow_up_only=true')).total, 0);
    const updatedSource = success(await write(owner, '/organizer' + path + '/notices', {
      ...gathering, body: '西门', supersedes_id: batchSource.id,
    }), 201);
    assert.deepEqual((await pendingGathering()).map(row => row.id), [updatedSource.id]);
    const retired = success(await alice.request('/me/notices?notice_id=' + supplement.id)).items[0];
    assert.equal(retired.is_current, false);
    assert.equal(retired.acknowledged_at, confirmed.acknowledged_at);

    // Withdrawing from the waitlist after a reapplication does not renew the allowance.
    const waitlisted = success(await write(owner, '/organizer/registrations/' + updated.id + '/decision', {
      decision: 'waitlisted', expected_version: updated.version,
    }));
    success(await write(alice, '/me/registrations/' + updated.id + '/withdraw', { expected_version: waitlisted.version }));
    const blocked = await submit(alice, [general, later], { questionnaire_version: newVersion });
    assert.equal(blocked.status, 409);
    assert.match(blocked.message, /重新报名机会已用完/);
    assert.equal(await db.registration.count({ where: { activity_id: batch.id, student_id: updated.student_id, item_id: general } }), 0);
    const otherItem = success(await submit(alice, [general], { questionnaire_version: newVersion }), 201).items[0];
    assert.equal(otherItem.reapplication_used, false);

    // 当前版已取消问卷，重报后仍可从活动详情回看本人原答卷。
    success(await write(bob, '/me/registrations/' + bRow.id + '/withdraw', { expected_version: bRow.version }));
    await setConfig(4, { ...config, questions: [] });
    success(await submit(bob, [role], { questionnaire_version: undefined }), 201);
    const [withoutSurvey] = (await detail(bob)).my_registrations;
    assert.equal(withoutSurvey.answers, undefined);
    assert.deepEqual(withoutSurvey.answer_history[0].answers, bRow.answers);
    const retained = (await detail(alice)).my_registrations.find(r => r.id === updated.id);
    assert.deepEqual(retained.answers, updated.answers);
    assert.deepEqual(retained.answer_history, updated.answer_history);
  });

  await t.test('决定和恢复等待学生锁期间收回负责人角色，不改变报名、申请、历史和事件', async () => {
    const next = await published('RECRUIT-ROLE-CHANGE');
    const submitted = success(await write(alice, '/activities/' + next.id + '/registrations', {}), 201).items[0];
    const exited = await db.registration.create({ data: { activity_id: next.id, student_id: b.student_id, status: 'exited' } });
    const pending = success(await request(bob, 'restoration', exited), 201);
    const before = await counts();
    const blocked = (row, send) => revokeWhileBlocked(db, created_by, 'organizer',
      tx => tx.$executeRaw`SELECT id FROM student WHERE id = ${row.student_id}::uuid FOR UPDATE`, send);
    const decision = await blocked(submitted, () => write(owner, '/organizer/activities/' + next.id + '/registration-decisions',
      { items: items([submitted]), decision: 'accepted' }));
    const restoration = await blocked(exited, () => finish(owner, 'restoration', pending, 'approved'));
    assert.deepEqual([decision.status, restoration.status], [403, 403]);
    assert.equal((await registration(submitted)).status, 'submitted');
    assert.equal((await registration(exited)).status, 'exited');
    assert.equal((await db.exitRequest.findUniqueOrThrow({ where: { id: pending.id } })).status, 'pending');
    assert.deepEqual(await counts(), before);
  });

  await t.test('9个录取加6个候补，两个学生竞争第15份有效报名，满项使多项提交全部回滚', async () => {
    const full = randomUUID(), free = randomUUID();
    const next = await published('RECRUIT-LAST-APPLICATION', {
      ...content, capacity: 10, registration_mode: 'batch', allow_multiple_roles: true, registration_items: [
        { id: full, role: '讲解', capacity: 9, waitlist_capacity: 6 },
        { id: free, role: '引导', capacity: 1, waitlist_capacity: 0 },
      ],
    });
    const prepared = Array.from({length:14},(_,i)=>({id:randomUUID(),username:String(8200000000+i),display_name:'名额测试'+i}));
    await db.account.createMany({data:prepared});
    const fixtureStudents = prepared.map(a=>({id:randomUUID(),student_no:a.username,account_id:a.id}));
    await db.student.createMany({data:fixtureStudents});
    await db.registration.createMany({data:fixtureStudents.map(r=>({student_id:r.id,activity_id:next.id,item_id:full,item_label:'讲解',status:'submitted'}))});
    const post = (u, ids) => write(u,'/activities/'+next.id+'/registrations',{published_revision:1,item_ids:ids});
    const results = await Promise.all([post(alice,[full]),post(bob,[full])]);
    assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
    const lose = results[0].status===409 ? alice : bob;
    assert.equal((await post(lose,[free,full])).code,'capacity_conflict');
    assert.equal(await db.registration.count({where:{activity_id:next.id,item_id:free}}),0);
    const rows = await db.registration.findMany({where:{activity_id:next.id,item_id:full}});
    assert.equal(rows.length,15);
    assert.ok(rows.every(r=>r.status==='submitted'));
    const decide = (rows, decision) => write(owner,'/organizer/activities/'+next.id+'/registration-decisions',{items:items(rows),decision});
    success(await decide(rows.slice(0,9),'accepted'));
    assert.equal((await decide(rows.slice(9,10),'accepted')).code,'capacity_conflict');
    success(await decide(rows.slice(9),'waitlisted'));
    const noWait = success(await post(lose,[free]),201).items[0];
    assert.equal((await decide([noWait],'waitlisted')).code,'capacity_conflict');
    const winner = lose === alice ? bob : alice;
    const conflict = await post(winner, [full, free]);
    assert.equal(conflict.code, 'capacity_conflict');
    assert.equal(conflict.details[0].row, 2);
    assert.equal(conflict.details[0].resource_id, free);
  });

  await t.test('按统一窗口报名和办理已过及进行中场次，未来场次可独立申请退出', async () => {
    const now = Date.now(), offset = hours => new Date(now + hours * 3600000).toISOString();
    const current = randomUUID(), future = randomUUID(), ended = randomUUID();
    const batch = await published('RECRUIT-IN-PROGRESS', {
      ...content, capacity: 3,
      schedule: { schedule_type: 'continuous', starts_at: offset(-48), ends_at: offset(48) },
      registration_opens_at: offset(-72), registration_closes_at: offset(24), registration_mode: 'batch', allow_multiple_slots: true,
      registration_items: [
        { id: current, starts_at: offset(-1), ends_at: offset(1), capacity: 1, waitlist_capacity: 0 },
        { id: future, starts_at: offset(24), ends_at: offset(26), capacity: 1, waitlist_capacity: 0 },
        { id: ended, starts_at: offset(-12), ends_at: offset(-10), capacity: 1, waitlist_capacity: 0 },
      ],
    });
    const rows = success(await write(alice,'/activities/'+batch.id+'/registrations',{published_revision:1,item_ids:[current,future,ended]}),201).items;
    const selected = [rows[2], rows[0], rows[1]];
    const conflict = await write(owner, '/organizer/activities/' + batch.id + '/registration-decisions',
      { items: items(selected), decision: 'waitlisted' });
    assert.equal(conflict.code, 'capacity_conflict');
    assert.deepEqual(conflict.details.map(d => [d.row, d.resource_id]), selected.map((r, i) => [i + 1, r.id]));
    const decide = rows => write(owner,'/organizer/activities/'+batch.id+'/registration-decisions',{items:items(rows),decision:'accepted'});
    assert.equal(success(await decide([rows[2]])).items[0].status,'accepted');
    const accepted = success(await decide(rows.slice(0,2))).items;
    assert.equal((await request(alice,'exit',accepted[0])).code,'invalid_state');
    success(await request(alice,'exit',accepted[1]),201);
  });

});

test('精确安排的最后实际结束时刻关闭招募，覆盖跨午夜、周期停办和补场', () => {
  const duration = { duration_start_date: '2026-11-01', duration_end_date: '2026-11-30' };
  const overnight = { starts_at: '2026-11-20T23:30:00+08:00', ends_at: '2026-11-21T01:00:00+08:00' };
  const weekly = { ...duration, schedule_type: 'weekly',
    weekly_slots: [{ weekday: 1, start_time: '23:30', end_time: '01:00', end_day_offset: 1 }],
    excluded_dates: ['2026-11-23', '2026-11-30'],
  };
  for (const [schedule, end] of [
    [{ ...duration, schedule_type: 'custom', slots: [overnight, { starts_at: '2026-11-01T08:00:00+08:00', ends_at: '2026-11-01T09:00:00+08:00' }] }, overnight.ends_at],
    [weekly, '2026-11-17T01:00:00+08:00'],
    [{ ...weekly, additional_slots: [overnight] }, overnight.ends_at],
  ]) {
    const cutoff = Date.parse(end);
    assert.ok(canDecide('published', { schedule }, cutoff - 1));
    assert.equal(canDecide('published', { schedule }, cutoff), false);
  }
});
