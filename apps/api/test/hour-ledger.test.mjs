import { result, withFlowAccounts } from './api-client.mjs';
import { checkHourPreview, prepareHourPreviewFixture } from './hour-preview-fixture.mjs';
import {
  approveHours, batchPath as detail, checkHourHttp, hourImports, myHours, previewHours as preview, submitHours as submit,
} from './hour-http-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { validate } from '../dist/validation.js';
import { authorizeHourLedger, readHourLedger } from '../dist/hours/read-ledger.js';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { revokeWhileBlocked, seedStudents } from './prepare-test-database.mjs';
import { ledgerActivity, ledgerDay } from './hour-ledger-fixture.mjs';

const reconciliation = (activity, batch) => hourImports(activity.id) + '/' + batch.id + '/reconciliation?service_date=';
const groupPath = '/organizer/hour-correction-groups';
const groupDecision = (group) => '/admin/hour-correction-groups/' + group.id + '/decision';
const decision = (batch) => '/admin' + detail(batch) + '/decision';
const approved = (batch, extra) => ({ expected_version: batch.version, decision: 'approved', ...extra });

async function myDay(client, day, history = false) {
  return myHours(client, '?from_date=' + day + '&to_date=' + day + '&include_history=' + history);
}

function pair(source, target, activity, day, hours = source.credited_hours) {
  return { source_record_id: source.id, expected_source_version: source.version,
    target_student_no: target.student_no, target_student_name: target.account.display_name, target_activity_id: activity.id,
    target_service_date: day, target_schedule_revision: 1, credited_hours: hours, reason: '核对后重新登记' };
}

async function compareExportRows(db, client, path, scope, filters) {
  validate('export_input', { ...scope, ...filters });
  const actor = await client.read('/me');
  const snapshot = await db.$transaction((tx) => readHourLedger(tx, actor, scope, filters),
    { isolationLevel: 'RepeatableRead' });
  const readPage = async page => {
    const params = new URLSearchParams({ ...filters, page: String(page), page_size: '1' });
    return validate('hour_record_page', await client.read(path + '?' + params));
  };
  const first = await readPage(1);
  const pages = [first];
  for (let page = 2; page <= first.total; page++) pages.push(await readPage(page));
  assert.deepEqual(snapshot.items, pages.flatMap((page) => page.items));
  for (const page of pages) {
    assert.equal(page.total, snapshot.total);
    assert.equal(page.total_hours, snapshot.total_hours);
  }
  return snapshot;
}

test('独立 PostgreSQL 时长账务、警告、并发与更正结案', { timeout: 90000 }, async (t) => {
  Logger.overrideLogger(['error']);
  await withFlowAccounts(t, async ({ db, app, newSession, owner, teacher, admin, student: alice, other: bob, sample: recruit }) => {
    const [a, o, b] = await db.student.findMany({ orderBy: { student_no: 'asc' }, take: 3, include: { account: true } });
    const archive = {
      title: '本活动时长', owner_account_id: o.account_id, location: '档案室', source_description: '经核对的现场签到表',
      starts_at: ledgerDay(20) + 'T00:00:00+08:00', ends_at: ledgerDay(1) + 'T23:59:59+08:00',
    };
    const createArchive = (client, body, key) => client.write('POST', '/admin/historical-activities', body, key);
    const archiveKey = randomUUID();
    const activity = validate('activity', result(await createArchive(teacher, archive, archiveKey), 201));
    await t.test('历史档案重复建档、授权、零容量快照和日程范围', async () => {
      assert.deepEqual(result(await createArchive(teacher, archive, archiveKey), 201), activity);
      const candidatePath = '/admin/historical-activities/owner-candidates?username=';
      assert.equal((await owner.request(candidatePath + 'demo.dual')).status, 403);
      const dual = (await teacher.read(candidatePath + 'demo.dual')).items;
      assert.equal(dual.length, 1);
      assert.equal(dual[0].student_no, undefined);
      assert.deepEqual((await teacher.read(candidatePath + a.student_no)).items, []);
      assert.equal(await db.auditEvent.count({ where: { resource_id: activity.id, action: 'create_historical_activity' } }), 1);
      assert.equal((await createArchive(owner, archive)).status, 403);
      assert.equal((await createArchive(teacher, { ...archive, owner_account_id: a.account_id })).status, 422);
      assert.equal((await createArchive(teacher, { ...archive, ends_at: new Date(Date.now() + 86400000).toISOString() })).status, 422);
      assert.equal(activity.status, 'archived');
      assert.equal(activity.published_revision, 1);
      assert.equal(activity.capacity, 0);
      assert.equal(activity.registration_phase, 'unavailable');
      assert.equal(activity.registration_opens_at, undefined);
      assert.equal(activity.registration_closes_at, undefined);
      const path = '/organizer/activities/' + activity.id;
      const detail = validate('managed_activity_detail', await owner.read(path));
      assert.equal(detail.published_snapshot.content.capacity, 0);
      assert.equal(detail.published_snapshot.revision_state, 'approved');
      assert.equal((await owner.read(path + '/members')).items.filter(m => m.member_role === 'owner').length, 1);
      assert.equal((await alice.request('/activities/' + activity.id)).status, 404);
      const date = ledgerDay(10);
      for (const [scope, actor, total] of [['public', alice, 0], ['mine', alice, 0], ['managed', owner, 1], ['all', teacher, 1]]) {
        const params = new URLSearchParams({ scope, q: activity.title, from: date + 'T00:00:00+08:00', to: date + 'T23:59:59+08:00' });
        assert.equal((await actor.read('/timeline?' + params)).total, total, scope);
      }
    });
    const participation = async (client, filter = '') => validate('participation_page',
      await client.read('/me/participations?activity_id=' + activity.id + filter));
    const other = await ledgerActivity(db, o.account_id, '跨活动时长');
    const worker = app.get(NoticeWorker);
    const sendForReview = async (activity, entries, mode) =>
      submit(owner, await preview(owner, activity, entries, mode));
    let source, crossRepair, wrong, missing;

    await t.test('校验摘要、失权送审、并发批准与通知回放', async () => {
      const day = ledgerDay();
      const batch = await preview(owner, activity, [{ student: a, day }]);
      assert.equal(batch.status, 'ready');
      assert.equal((await myDay(alice, day)).total_hours, '0.0');
      const summaries = '/hour-import-summaries?scope=activity&activity_id=' + activity.id;
      const page = validate('hour_import_summary_page', await owner.read(summaries));
      assert.deepEqual(page.items.map(item => item.id), [batch.id]);
      assert.equal(page.items[0].batch_code, batch.batch_code);
      assert.equal(page.items[0].created_at, batch.created_at);
      assert.equal((await owner.request('/hour-import-summaries?scope=review')).status, 403);
      assert.equal((await owner.request('/hour-import-summaries?scope=activity')).status, 422);
      assert.equal((await teacher.request('/hour-import-summaries')).status, 422);
      assert.equal((await teacher.read('/hour-import-summaries?scope=review&status=ready&mode=new&page_size=1')).items[0].id, batch.id);
      assert.equal((await owner.read(summaries + '&page=2&page_size=1')).items.length, 0);
      const path = detail(batch) + '/submit', body = { expected_version: batch.version, source_hash: batch.source_hash };
      assert.equal((await owner.write('POST', path, { ...body, source_hash: 'stale' })).status, 409);
      const memberKey = { activity_id: activity.id, account_id: o.account_id };
      await db.activityMember.delete({ where: { activity_id_account_id: memberKey } });
      assert.equal((await owner.request(summaries)).status, 404);
      assert.equal((await owner.write('POST', path, body)).status, 404);
      await db.activityMember.create({ data: { ...memberKey, member_role: 'owner' } });
      const key = randomUUID();
      const pending = result(await owner.write('POST', path, body, key), 200);
      assert.deepEqual(result(await owner.write('POST', path, body, key), 200), pending);
      assert.equal(pending.status, 'pending_review');
      assert.equal(pending.submitted_by_name, o.account.display_name);
      assert.equal((await myDay(alice, day)).total_hours, '0.0');
      assert.equal((await bob.request(detail(pending) + '/rows')).status, 404);
      assert.equal((await alice.request(detail(pending) + '/rows')).status, 403);
      assert.equal((await alice.request('/admin/students/' + b.id + '/hours')).status, 403);
      assert.equal((await teacher.read('/admin/hour-imports?status=pending_review')).items[0].id, batch.id);
      assert.equal((await participation(alice)).total, 0);
      assert.equal((await teacher.request('/me/participations')).status, 403);
      const api = decision(pending), input = approved(pending), approveKey = randomUUID();
      const [left, right] = await Promise.all([teacher.write('POST', api, input, approveKey), admin.write('POST', api, input, approveKey)]);
      assert.deepEqual([left.status, right.status].sort(), [200, 409]);
      const winner = left.status === 200 ? teacher : admin;
      const saved = result(left.status === 200 ? left : right, 200);
      assert.deepEqual(result(await winner.write('POST', api, input, approveKey), 200), saved);
      const { items, total_hours } = await myDay(alice, day);
      assert.equal(total_hours, '2.0');
      assert.equal(items.length, 1);
      const [archived] = (await participation(alice, '&status=unregistered')).items;
      assert.deepEqual(archived.registrations, []);
      assert.equal(archived.total_hours, total_hours);
      for (const field of ['activity_scope', 'schedule', 'location', 'group_join_instructions', 'group_qr_id'])
        assert.equal(archived[field], undefined);
      assert.equal((await participation(bob)).total, 0);
      const focused = '/me/hours?record_id=' + items[0].id;
      assert.deepEqual((await alice.read(focused)).items.map(row => row.id), [items[0].id]);
      assert.equal((await bob.read(focused)).total, 0);
      source = items[0];
      assert.equal(source.batch_id, pending.id);
      assert.equal(source.origin_schedule_revision, 1);
      assert.equal((await myDay(bob, day)).total_hours, '0.0');
      assert.equal(await db.auditEvent.count({ where: { resource_id: pending.id, action: 'approve' } }), 1);
      assert.equal(await db.notificationEvent.count({ where: { resource_id: pending.id, event_type: 'hours_result' } }), 1);
      const duplicate = await preview(owner, activity, [{ student: a, day }]);
      assert.equal(duplicate.valid_count, 0);
      assert.equal((await owner.write('POST', detail(duplicate) + '/submit',
        { expected_version: duplicate.version, source_hash: duplicate.source_hash })).status, 422);

      const application = result(await alice.write('POST', '/activities/' + recruit.id + '/registrations', {}), 201).items[0];
      const recruitDecision = { expected_version: application.version, decision: 'accepted' }, recruitKey = randomUUID();
      const recruitPath = '/organizer/registrations/' + application.id + '/decision';
      const accepted = result(await owner.write('POST', recruitPath, recruitDecision, recruitKey), 200);
      assert.deepEqual(result(await owner.write('POST', recruitPath, recruitDecision, recruitKey), 200), accepted);
      for (let i = 0; i < 3; i++) await worker.drain();
      for (const kind of ['hours_result', 'result']) {
        const page = await alice.read('/me/notices?notice_kind=' + kind);
        assert.equal(page.total, 1);
        const noticeUrl = '/me/notices?notice_id=' + page.items[0].id;
        const notice = validate('notice', (await alice.read(noticeUrl)).items[0]);
        if (kind === 'hours_result') {
          assert.deepEqual(notice.result_targets, [{ kind: 'hours', id: batch.id }]);
          assert.equal(notice.activity_scope, undefined);
          assert.equal((await bob.read(noticeUrl)).total, 0);
          const records = '/me/hours?source_id=' + batch.id + '&include_history=true&activity_id=';
          assert.equal((await alice.read(records + other.id)).total, 0);
          assert.deepEqual((await alice.read(records + activity.id)).items.map(r => r.id), [source.id]);
          assert.equal((await bob.read(records + activity.id)).total, 0);
          const joined = await db.registration.createManyAndReturn({ data: ['accepted', 'exited'].map(status => ({
            student_id: a.id, activity_id: activity.id, status, item_id: randomUUID(), item_label: '原岗位' + status,
          })) });
          try {
            const [entry] = (await participation(alice)).items;
            assert.equal(entry.registrations.length, 2);
            assert.equal(entry.activity_scope, 'mine');
            assert.deepEqual(entry.schedule, activity.schedule);
            assert.equal(entry.total_hours, total_hours);
            assert.equal((await alice.read(noticeUrl)).items[0].activity_scope, 'mine');
            assert.equal((await alice.request('/activities/' + activity.id + '?scope=mine')).status, 200);
          } finally { await db.registration.deleteMany({ where: { id: { in: joined.map(r => r.id) } } }); }
        } else assert.equal(notice.activity_scope, 'public');
      }
    });

    await t.test('本人反馈、跨人修复与分别结案', async () => {
      const day = ledgerDay();
      wrong = result(await alice.write('POST', '/me/appeals', {
        target_type: 'hours', target_id: source.id, description: '实际未参加，申请核实错记',
      }), 201);
      const claim = { target_type: 'missing_hours', activity_id: activity.id, service_date: day,
        requested_hours: '2.0', description: '未报名，当天现场协助资料归档' };
      const candidates = (client) => client.request('/me/appeal-activities?status=archived&q=' + encodeURIComponent(activity.title));
      assert.equal(result(await candidates(bob), 200).total, 0);
      assert.equal((await bob.write('POST', '/me/appeals', claim)).status, 404);
      assert.equal(result(await candidates(alice), 200).items[0].id, activity.id);
      result(await owner.write('POST', '/organizer/activities/' + activity.id + '/incidents', {
        service_date: day, kind: 'unregistered_participation', facts: '现场签到簿已核实',
        people: [{ student_no: b.student_no, student_name: b.account.display_name }],
      }), 201);
      assert.deepEqual(result(await candidates(bob), 200).items, [{ id: activity.id, title: activity.title, activity_code: activity.activity_code }]);
      assert.equal((await participation(bob)).items[0].incident_count, 1);
      const duplicate = await Promise.all([bob.write('POST', '/me/appeals', claim), bob.write('POST', '/me/appeals', claim)]);
      assert.deepEqual(duplicate.map((r) => r.status).sort(), [201, 409]);
      missing = result(duplicate.find((r) => r.status === 201), 201);
      assert.equal((await participation(bob)).items[0].appeal_count, 1);
      const appeals = '/me/appeals?activity_id=';
      assert.deepEqual((await bob.read(appeals + activity.id)).items.map(r => r.id), [missing.id]);
      assert.equal((await bob.read(appeals + other.id + '&appeal_id=' + missing.id)).total, 0);
      assert.equal((await bob.request(appeals + 'invalid')).status, 422);
      assert.equal((await alice.write('POST', '/me/appeals', { ...claim, service_date: ledgerDay(-3) })).status, 422);
      assert.equal((await bob.write('POST', '/me/appeals', { target_type: 'hours', target_id: source.id, description: '试读' })).status, 404);
      const own = await owner.read('/organizer/activities/' + activity.id + '/appeals');
      assert.deepEqual(new Set(own.items.map((row) => row.id)), new Set([wrong.id, missing.id]));
      const data = { items: [pair(source, b, activity, day)], reason: '已核对学生记录', appeal_id: wrong.id };
      const oversized = await owner.write('POST', groupPath, {
        ...data, items: [{ ...data.items[0], target_schedule_revision: 2147483648 }],
      });
      assert.equal(oversized.status, 422);
      crossRepair = validate('hour_correction_group', result(await owner.write('POST', groupPath, data), 201));
      assert.equal((await bob.request('/hour-correction-groups/' + crossRepair.id)).status, 404);
      assert.equal((await myDay(alice, day)).total_hours, '2.0');
      assert.equal((await myDay(bob, day)).total_hours, '0.0');
      const close = (appeal, action, extra = {}) => teacher.write('POST', '/admin/appeals/' + appeal.id + '/decision', {
        expected_version: appeal.version, decision: 'resolved', resolution_action: action, reason: b.account.display_name + ' 由老师核实',
        correction_group_id: crossRepair.id, ...extra,
      });
      const candidatePath = (appeal, action, origin, page = 1) => '/admin/appeals/' + appeal.id +
        '/resolution-candidates?' + new URLSearchParams({ action, origin, page: String(page), page_size: '1' });
      const rekeyPath = candidatePath(wrong, 'rekey_hours', 'group');
      assert.equal((await owner.request(rekeyPath)).status, 403);
      assert.equal((await teacher.read(rekeyPath)).total, 0);
      assert.equal((await close(wrong, 'rekey_hours')).status, 422);
      const replacePair = item => db.hourCorrectionGroup.update({
        where: { id: crossRepair.id }, data: { items: [item] },
      });
      const [savedPair] = crossRepair.items;
      for (const item of [
        { ...savedPair, target_schedule_revision: null },
        { ...savedPair, target_schedule_revision: '1' },
        { ...savedPair, source_record: { ...savedPair.source_record, origin_schedule_revision: 1.5 } },
      ]) {
        await replacePair(item);
        const attempt = await teacher.write('POST', groupDecision(crossRepair), approved(crossRepair));
        assert.deepEqual([attempt.status, attempt.code], [409, 'version_conflict']);
      }
      assert.equal(await db.hourRecord.count({ where: { correction_group_id: crossRepair.id } }), 0);
      await replacePair(savedPair);
      const repaired = result(await teacher.write('POST', groupDecision(crossRepair), approved(crossRepair)), 200);
      assert.equal(repaired.status, 'approved');
      const eligible = await teacher.read(rekeyPath);
      assert.deepEqual([eligible.total, eligible.items.map(item => item.id)], [1, [repaired.id]]);
      assert.deepEqual((await teacher.read(candidatePath(wrong, 'rekey_hours', 'group', 2))).items, []);
      assert.equal((await teacher.read(candidatePath(missing, 'add_missing_hours', 'group'))).items[0].id, repaired.id);
      const target = repaired.items[0].new_record_id;
      assert.equal((await close(wrong, 'rekey_hours', { result_hour_record_ids: [target] })).status, 422);
      assert.deepEqual(result(await close(wrong, 'rekey_hours'), 200).result_hour_record_ids, [source.id]);
      assert.deepEqual(result(await close(missing, 'add_missing_hours'), 200).result_hour_record_ids, [target]);
      assert.equal((await myDay(alice, day)).total_hours, '0.0');
      const history = (await myDay(alice, day, true)).items;
      assert.deepEqual(history.map(({ id, status, batch_id, voided_by_group_id }) => [id, status, batch_id, voided_by_group_id]),
        [[source.id, 'voided', source.batch_id, crossRepair.id]]);
      const ownNow = await myDay(bob, day);
      assert.equal(ownNow.total_hours, '2.0');
      assert.equal(ownNow.items[0].id, target);
      assert.equal(ownNow.items[0].correction_group_id, crossRepair.id);
      const rekeyFilter = { from_date: day, to_date: day, include_history: true };
      const rekeyRows = await compareExportRows(db, owner, '/organizer/activities/' + activity.id + '/hours',
        { type: 'activity_hours', activity_id: activity.id }, rekeyFilter);
      assert.equal(rekeyRows.total_hours, '2.0');
      assert.deepEqual(rekeyRows.items.map(({ id, status }) => [id, status]), [[target, 'current'], [source.id, 'voided']]);
      const aExport = await compareExportRows(db, alice, '/me/hours', { type: 'my_hours' }, rekeyFilter);
      const bExport = await compareExportRows(db, teacher, '/admin/students/' + b.id + '/hours',
        { type: 'admin_student_hours', student_id: b.id }, rekeyFilter);
      assert.deepEqual(aExport.items.map((row) => row.id), [source.id]);
      assert.deepEqual(bExport.items.map((row) => row.id), [target]);
      const r1 = (await alice.read('/me/appeals?appeal_id=' + wrong.id)).items[0];
      const r2 = (await bob.read('/me/appeals?appeal_id=' + missing.id)).items[0];
      assert.deepEqual([r1.resolution, r2.resolution], ['本人错记时长已撤销', '本人 2.0 小时已补记']);
      assert.doesNotMatch(JSON.stringify(r1), new RegExp(target + '|' + b.account.display_name));
      assert.equal((await alice.read('/me/appeals?appeal_id=' + missing.id)).total, 0);
      await worker.drain();
      const ownerFeedback = await owner.read('/me/notices?notice_kind=other&activity_id=' + activity.id);
      assert.equal(ownerFeedback.total, 2); // 错记和漏记各向活动负责人投递一次。
      const aNotices = await alice.read('/me/notices?notice_kind=hours_result');
      const bNotices = await bob.read('/me/notices?notice_kind=hours_result');
      assert.ok(aNotices.items.some((notice) => notice.body.includes('已撤销')));
      assert.ok(bNotices.items.some((notice) => notice.body.includes('已补记')));
      assert.doesNotMatch(JSON.stringify(aNotices), /已补记|同学乙/);
      assert.doesNotMatch(JSON.stringify(bNotices), /已撤销|体验学生/);
      const appealNotice = (await alice.read('/me/notices?notice_kind=appeal_result')).items[0];
      const destinations = (await alice.read('/me/notices?notice_id=' + appealNotice.id)).items[0].result_targets;
      assert.deepEqual(destinations, [{ kind: 'appeal', id: wrong.id }]);
      const missedDay = ledgerDay(3);
      const missed = result(await bob.write('POST', '/me/appeals', { ...claim, service_date: missedDay }), 201);
      const supplemental = await sendForReview(activity, [{ student: b, day: missedDay }]);
      const closeSupplemental = () => teacher.write('POST', '/admin/appeals/' + missed.id + '/decision', {
        expected_version: missed.version, decision: 'resolved', resolution_action: 'add_missing_hours',
        reason: '已核对真实服务', correction_batch_id: supplemental.id,
      });
      assert.equal((await closeSupplemental()).status, 422);
      await approveHours(teacher, supplemental);
      // A newer unrelated approval used to occupy page one of this activity's batch picker.
      const unrelated = await sendForReview(activity, [{ student: a, day: ledgerDay(16) }]);
      await approveHours(teacher, unrelated);
      const first = await teacher.read(candidatePath(missed, 'add_missing_hours', 'batch'));
      assert.deepEqual([first.total, first.items.map(item => item.id)], [1, [supplemental.id]]);
      const wrongOrigin = await teacher.write('POST', '/admin/appeals/' + missed.id + '/decision', {
        expected_version: missed.version, decision: 'resolved', resolution_action: 'add_missing_hours',
        reason: '核对结果', correction_batch_id: unrelated.id,
      });
      assert.equal(wrongOrigin.status, 422);
      const page = await myDay(bob, missedDay);
      assert.deepEqual(result(await closeSupplemental(), 200).result_hour_record_ids, [page.items[0].id]);
    });

    await t.test('跨活动改记给同一学生只关联本人的有效目标', async () => {
      const day = ledgerDay(17);
      const initial = await sendForReview(activity, [{ student: a, day }]);
      await approveHours(teacher, initial);
      const record = (await myDay(alice, day)).items[0];
      const appeal = result(await alice.write('POST', '/me/appeals', {
        target_type: 'hours', target_id: record.id, description: '服务时长记到了另一个活动',
      }), 201);
      const group = result(await owner.write('POST', groupPath, { items: [pair(record, a, other, day)],
        reason: '根据服务签到表核对活动', appeal_id: appeal.id }), 201);
      const fixed = result(await teacher.write('POST', groupDecision(group), approved(group)), 200);
      const path = '/admin/appeals/' + appeal.id;
      const choices = await teacher.read(path + '/resolution-candidates?action=rekey_hours&origin=group');
      assert.deepEqual(choices.items.map(item => item.id), [group.id]);
      const closed = result(await teacher.write('POST', path + '/decision', { expected_version: appeal.version,
        decision: 'resolved', resolution_action: 'rekey_hours', correction_group_id: group.id, reason: '核对完成' }), 200);
      assert.deepEqual(closed.result_hour_record_ids, [record.id, fixed.items[0].new_record_id]);
      await worker.drain();
      const publications = await db.notificationEvent.findMany({
        where: { resource_id: group.id, event_type: 'hours_result' }, select: { id: true },
      });
      const notices = await db.notice.findMany({ where: { source_event_id: { in: publications.map(e => e.id) } } });
      assert.deepEqual(notices.map(n => n.activity_id).sort(), [activity.id, other.id].sort());
      for (const n of notices) {
        const detail = (await alice.read('/me/notices?notice_id=' + n.id)).items[0];
        assert.deepEqual(detail.result_targets, [{kind:'hours', id:group.id}]);
        const sourceQuery = '/me/hours?source_id=' + detail.result_targets[0].id + '&include_history=true';
        assert.equal((await alice.request(sourceQuery)).status, 422);
        const scoped = sourceQuery + '&activity_id=' + detail.activity_id;
        const affected = await alice.read(scoped);
        assert.deepEqual(affected.items.map(r => [r.activity_id, r.status]), [
          [n.activity_id, n.activity_id === activity.id ? 'voided' : 'current'],
        ]);
        assert.equal((await bob.read(scoped)).total, 0);
      }
    });

    await t.test('审核前并发改变累计，409 快照和 422 依据分开，保留原行核实', async () => {
      const day = ledgerDay(5);
      const first = await sendForReview(other, [{ student: a, day, hours: '22.0' }]);
      await approveHours(teacher, first);
      const pending = await sendForReview(activity, [{ student: a, day, flag: '有', note: '测试现场事实甲' }]);
      assert.equal(pending.warnings.length, 0);
      const update = await sendForReview(other, [{ student: a, day, hours: '23.0' }], 'correction');
      await approveHours(teacher, update);
      const review = { row_number: 2, decision: 'confirmed', reason: '核对签到与服务记录' };
      const conflict = await teacher.write('POST', decision(pending), approved(pending, {
        warning_snapshot_hash: pending.warning_snapshot_hash, misconduct_reviews: [review],
      }));
      assert.equal(conflict.status, 409);
      assert.equal(conflict.code, 'warning_review_required');
      assert.equal(conflict.context.warnings[0].projected_daily_hours, '25.0');
      assert.equal(await db.incident.count({ where: { source_batch_id: pending.id } }), 0);
      assert.equal((await teacher.write('POST', decision(pending), approved(pending, {
        warning_snapshot_hash: conflict.context.warning_snapshot_hash, misconduct_reviews: [review],
      }))).status, 422);
      const accepted = result(await teacher.write('POST', decision(pending), approved(pending, {
        warning_snapshot_hash: conflict.context.warning_snapshot_hash, reason: '已核对服务跨度', misconduct_reviews: [review],
      })), 200);
      const rows = (await teacher.read(detail(accepted) + '/rows')).items;
      assert.equal(rows[0].misconduct_review.decision, 'confirmed');
      const incident = (await alice.read('/me/incidents')).items.find((item) => item.source_batch_id === pending.id);
      assert.equal(incident.service_date, day);
      assert.equal(incident.source_row_number, review.row_number);
      const reread = await preview(owner, activity, [{ student: a, day, flag: '有', note: '测试现场事实甲' }]);
      const repeatedRow = (await teacher.read(detail(reread) + '/rows')).items[0];
      assert.equal(repeatedRow.misconduct_review.incident_id, incident.id);
      assert.equal(reread.misconduct_review_required_count, 0);
      assert.doesNotMatch(JSON.stringify(incident), /测试现场事实甲/);
      const candidates = await owner.read('/organizer/activities/' + activity.id +
        '/participants?purpose=incident&q=' + a.student_no);
      assert.deepEqual(candidates.items.map(row => [row.student_id, row.has_active_registration]), [[a.id, false]]);
      assert.equal(incident.occurred_at, undefined);
      assert.equal(await db.auditEvent.count({ where: { resource_id: accepted.id, action: 'approve' } }), 1);
      assert.doesNotMatch(JSON.stringify(await myDay(alice, day)), /测试现场事实甲/);

      const decreases = await sendForReview(other, [{ student: a, day, hours: '21.0' }], 'correction');
      assert.equal(decreases.warnings.length, 0);
      const verification = await sendForReview(activity, [{ student: a, day, flag: '有', note: '测试现场事实乙' }]);
      assert.equal(verification.review_only_count, 1);
      assert.equal(verification.projected_delta_hours, '0.0');
      const before = (await myDay(alice, day)).items.find((row) => row.activity_id === activity.id);
      await approveHours(teacher, decreases);
      const stale = await teacher.write('POST', decision(verification), approved(verification, {
        warning_snapshot_hash: verification.warning_snapshot_hash, misconduct_reviews: [review],
      }));
      assert.equal(stale.code, 'warning_review_required');
      assert.deepEqual(stale.context.warnings, []);
      result(await teacher.write('POST', decision(verification), approved(verification, {
        warning_snapshot_hash: stale.context.warning_snapshot_hash,
        misconduct_reviews: [{ ...review, decision: 'rejected' }],
      })), 200);
      const after = (await myDay(alice, day)).items.find((row) => row.activity_id === activity.id);
      assert.equal(after.id, before.id);
      assert.equal(after.credited_hours, before.credited_hours);
      assert.equal(after.batch_id, before.batch_id);
      assert.equal(await db.incident.count({ where: { activity_id: activity.id, student_id: a.id } }), 1);
      const repeat = await preview(owner, activity, [{ student: a, day, flag: '有', note: '测试现场事实乙' }]);
      assert.equal(repeat.valid_count, 0);
      const returned = (await teacher.read(detail(repeat) + '/rows')).items[0];
      assert.equal(returned.misconduct_review.source_batch_id, verification.id);
      const appeal = { target_type: 'incident', target_id: incident.id, description: '请复核本人现场记录' };
      const appealKey = randomUUID();
      const firstAppeal = result(await alice.write('POST', '/me/appeals', appeal, appealKey), 201);
      result(await teacher.write('POST', '/admin/incidents/' + incident.id + '/revoke',
        { expected_version: incident.version, reason: '后续复核已撤销' }), 200);
      assert.deepEqual(result(await alice.write('POST', '/me/appeals', appeal, appealKey), 201), firstAppeal);
      assert.equal((await alice.write('POST', '/me/appeals', appeal)).status, 404);
      assert.equal((await myDay(alice, day)).total_hours, '23.0');
    });

    await t.test('整组目标冲突回滚，活动范围收回后整组不可见', async () => {
      const days = [ledgerDay(7), ledgerDay(8)];
      const input = days.map((day) => ({ student: a, day }));
      const original = await sendForReview(activity, input);
      await approveHours(teacher, original);
      const originals = await Promise.all(days.map(async (day) => (await myDay(alice, day)).items[0]));
      const pairs = originals.map((record, idx) => pair(record, b, other, days[idx]));
      const payload = { items: pairs, reason: '跨活动核对错账' };
      const repeatedTarget = await owner.write('POST', groupPath, {
        ...payload, items: [pairs[0], { ...pairs[1], target_service_date: pairs[0].target_service_date }],
      });
      assert.equal(repeatedTarget.status, 409);
      assert.equal(repeatedTarget.code, 'target_key_conflict');
      const idempotency = randomUUID();
      const group = result(await owner.write('POST', groupPath, payload, idempotency), 201);
      const member = { activity_id: other.id, account_id: o.account_id };
      await db.activityMember.delete({ where: { activity_id_account_id: member } });
      const groupUrl = '/hour-correction-groups/' + group.id;
      assert.equal((await owner.request(groupUrl)).status, 404);
      assert.equal((await owner.read('/organizer/activities/' + activity.id + '/hour-correction-groups'))
        .items.some((item) => item.id === group.id), false);
      assert.equal((await owner.write('POST', groupUrl + '/withdraw', { expected_version: group.version, reason: '撤回' })).status, 404);
      assert.equal((await owner.write('POST', groupPath, payload, idempotency)).status, 404);
      await db.activityMember.create({ data: { ...member, member_role: 'owner' } });
      const occupier = await sendForReview(other, [{ student: b, day: days[1], hours: '1.0' }]);
      await approveHours(teacher, occupier);
      const attempt = await teacher.write('POST', groupDecision(group), approved(group));
      assert.equal(attempt.status, 409);
      assert.equal(attempt.code, 'target_key_conflict');
      assert.equal((await teacher.read(groupUrl)).status, 'pending_review');
      for (const day of days) assert.equal((await myDay(alice, day)).total_hours, '2.0');
      assert.equal((await myDay(bob, days[0])).total_hours, '0.0');
      assert.equal((await myDay(bob, days[1])).total_hours, '1.0');
      assert.equal(await db.auditEvent.count({ where: { resource_id: group.id, action: 'approve' } }), 0);
      assert.equal(await db.notificationEvent.count({ where: { resource_id: group.id } }), 0);
      assert.equal(result(await owner.write('POST', groupUrl + '/withdraw',
        { expected_version: group.version, reason: '目标记录已存在' }), 200).status, 'withdrawn');
    });

    await t.test('更正保留历史，三种读取和无分页的导出读取一致，撤销与驳回', async () => {
      const days = [ledgerDay(10), ledgerDay(11)];
      const pending = await sendForReview(activity, days.map((day) => ({ student: a, day, hours: '501.1' })));
      result(await teacher.write('POST', decision(pending), approved(pending, { reason: '专项核对并接受警告', warning_snapshot_hash: pending.warning_snapshot_hash })), 200);
      const corrected = await sendForReview(activity, [{ student: a, day: days[0], hours: '502.0' }], 'correction');
      result(await teacher.write('POST', decision(corrected), approved(corrected, { reason: '核对准确小时数', warning_snapshot_hash: corrected.warning_snapshot_hash })), 200);
      const dateFilters = { from_date: days[1], to_date: days[0], include_history: true };
      const params = new URLSearchParams({ ...dateFilters, page_size: '1' });
      const [p1, p2] = await Promise.all([myHours(alice, '?' + params), myHours(alice, '?' + params + '&page=2')]);
      assert.deepEqual([p1.total_hours, p2.total_hours, p1.total], ['1003.1', '1003.1', 3]);
      const byActivity = await myHours(alice, '?activity_id=' + activity.id + '&include_history=true');
      assert.equal((await participation(alice)).items[0].total_hours, byActivity.total_hours);
      const beyond = await myHours(alice, '?' + params + '&page=4');
      assert.deepEqual([beyond.items, beyond.total, beyond.total_hours], [[], 3, '1003.1']);
      assert.equal(p2.items[0].status, 'superseded');
      assert.equal(p1.items[0].supersedes_record_id, p2.items[0].id);
      const activityPath = '/organizer/activities/' + activity.id + '/hours';
      const activityScope = { type: 'activity_hours', activity_id: activity.id };
      const unpaged = await compareExportRows(db, alice, '/me/hours', { type: 'my_hours' }, dateFilters);
      const activityHours = await compareExportRows(db, owner, activityPath, activityScope, dateFilters);
      const staffHours = await compareExportRows(db, teacher, '/admin/students/' + a.id + '/hours',
        { type: 'admin_student_hours', student_id: a.id }, dateFilters);
      assert.deepEqual(activityHours, unpaged);
      assert.deepEqual(staffHours, unpaged);
      assert.deepEqual([unpaged.total_hours, unpaged.items.map((row) => row.status)], ['1003.1', ['current', 'superseded', 'current']]);
      assert.deepEqual([...new Set(unpaged.items.map((row) => row.student_no))], ['0000000001']);
      assert.equal((await alice.request('/me/hours?from_date=2026-02-30')).status, 422);
      const organizer = await owner.read('/me');
      const reauthorize = () => db.$transaction((tx) => authorizeHourLedger(tx, organizer, activityScope));
      assert.deepEqual(await reauthorize(), { activity_id: activity.id });
      const member = await db.activityMember.delete({
        where: { activity_id_account_id: { activity_id: activity.id, account_id: o.account_id } },
      });
      try {
        await assert.rejects(reauthorize, (error) => error.getStatus?.() === 404);
        assert.equal((await owner.request(activityPath)).status, 404);
      } finally {
        await db.activityMember.create({ data: member });
      }
      const target = p1.items[0];
      const voidPath = '/organizer/hour-records/' + target.id + '/void-requests';
      const voidArgs = { expected_version: target.version, reason: '整笔误录' };
      const revoke = result(await owner.write('POST', voidPath, voidArgs), 201);
      assert.equal((await owner.write('POST', voidPath, voidArgs)).status, 409);
      assert.equal((await myDay(alice, days[0])).total_hours, '502.0');
      const denied = result(await teacher.write('POST', decision(revoke), {
        expected_version: revoke.version, decision: 'rejected', reason: '再次确认再撤销',
      }), 200);
      assert.equal(denied.status, 'rejected');
      assert.equal((await myDay(alice, days[0])).total_hours, '502.0');
      const again = result(await owner.write('POST', voidPath, voidArgs), 201);
      await approveHours(teacher, again);
      const history = await myDay(alice, days[0], true);
      assert.equal(history.total_hours, '0.0');
      assert.deepEqual(history.items.map((row) => row.status), ['voided', 'superseded']);
      assert.equal(history.items[0].voided_by_batch_id, again.id);
      const restored = await sendForReview(activity, [{ student: a, day: days[0], hours: '2.0' }], 'correction');
      assert.equal(restored.projected_delta_hours, '2.0');
      await approveHours(teacher, restored);
      assert.equal((await myDay(alice, days[0])).items[0].supersedes_record_id, target.id);
      const dual = await newSession('dual');
      const ownBatch = await submit(dual, await preview(dual, activity, [{ student: b, day: ledgerDay(13) }]));
      assert.equal((await dual.write('POST', decision(ownBatch), approved(ownBatch))).status, 403);
    });

    await t.test('送审时按锁内累计复核空备注，冻结最新批次和行警告', async () => {
      const day = ledgerDay(18), target = await ledgerActivity(db, o.account_id, '送审重新核账');
      await db.registration.create({ data: { activity_id: target.id, student_id: a.id, status: 'accepted',
        submitted_at: new Date(ledgerDay(20)), history: { create: {
          version: 1, status: 'accepted', submitted_at: new Date(ledgerDay(20)), changed_at: new Date(ledgerDay(20)),
        } } } });
      const clean = await preview(owner, target, [{ student: a, day, note: '' }]);
      const explained = await preview(owner, target, [{ student: a, day, note: '另参加晚场' }]);
      assert.equal(clean.warnings.length, 0);
      const extra = await sendForReview(other, [{ student: a, day, hours: '23.0' }]);
      await approveHours(teacher, extra);
      const refused = await owner.write('POST', detail(clean) + '/submit',
        { expected_version: clean.version, source_hash: clean.source_hash });
      assert.equal(refused.status, 422);
      assert.equal(refused.details[0].row, 2);
      assert.equal((await owner.read(detail(clean))).status, 'ready');
      const pending = await submit(owner, explained);
      assert.equal(pending.warnings[0].projected_daily_hours, '25.0');
      const row = (await owner.read(detail(pending) + '/rows')).items[0];
      assert.deepEqual(row.warnings, pending.warnings);
      assert.notEqual(explained.warning_snapshot_hash, pending.warning_snapshot_hash);
    });

    await t.test('补录和撤销沿用旧获批安排，当前标题和原始服务版本可分别追溯', async () => {
      const archived = await ledgerActivity(db, o.account_id, '原安排');
      const day = ledgerDay(20);
      await db.activity.update({
        where: { id: archived.id },
        data: { published_revision: 2, working_revision: 2, revisions: { create: {
          revision: 2, revision_state: 'approved', created_by: o.account_id, approved_at: new Date(),
          content: { title: '更新后的安排', schedule: {
            schedule_type: 'date_range', duration_start_date: ledgerDay(3), duration_end_date: ledgerDay(1),
          } },
        } } },
      });
      const submitted_at = new Date(ledgerDay(21));
      const accepted = { activity_id: archived.id, status: 'accepted', submitted_at };
      await db.registration.create({ data: { ...accepted, student_id: a.id,
        history: { create: { version: 1, status: 'accepted', submitted_at, changed_at: submitted_at } },
      } });
      await db.registration.create({ data: { ...accepted, student_id: b.id } });
      const batch = await preview(owner, archived, [{ student: a, day }], 'new', 1);
      const read = (target, status) => owner.read(reconciliation(archived, target) + day + '&status=' + status);
      const unknown = await read(batch, 'uncertain');
      assert.deepEqual(unknown.items.map(person => person.student_id), [b.id]);
      assert.match(unknown.items[0].assignments[0], /历史不完整/);
      assert.deepEqual([batch.activity_title, batch.schedule_revision], ['更新后的安排', 1]);
      const pending = await submit(owner, batch);
      const key = randomUUID();
      const approve = () => teacher.write('POST', decision(pending), approved(pending), key);
      const where = { batch_id_row_number: { batch_id: batch.id, row_number: 2 } };
      const { detail: original } = await db.hourImportRow.findUniqueOrThrow({ where });
      const replace = detail => db.hourImportRow.update({ where, data: { detail } });
      // 旧预览缺少绑定版本或版本超出数据库范围时，应按版本冲突拒绝入账。
      for (const bound_schedule_revision of [undefined, null, 1.5, 2147483648]) {
        await replace({ ...original, bound_schedule_revision });
        const response = await approve();
        assert.deepEqual([response.status, response.code], [409, 'version_conflict'], String(bound_schedule_revision));
      }
      assert.deepEqual(await teacher.read(detail(pending)), pending);
      assert.equal(await db.hourRecord.count({ where: { batch_id: batch.id } }), 0);
      await replace(original);
      result(await approve(), 200);
      const record = (await myDay(alice, day)).items.find(row => row.activity_id === archived.id);
      assert.deepEqual([record.origin_schedule_revision, record.activity_title], [1, '原安排']);
      const mixed = await preview(owner, archived, [{ student: a, day }, { student: a, day: ledgerDay(2) }]);
      const rows = (await owner.read(detail(mixed) + '/rows')).items;
      assert.deepEqual(rows.map(row => [row.action, row.bound_schedule_revision]), [['skip_identical', 1], ['add', 2]]);
      const historical = await read(mixed, 'listed');
      assert.equal(historical.items[0].schedule_revision, 1);
      assert.match(historical.items[0].note, /仅有日期/);
      const request = result(await owner.write('POST', '/organizer/hour-records/' + record.id + '/void-requests',
        { expected_version: record.version, reason: '核对旧版' }), 201);
      assert.equal(request.activity_title, '原安排');
      await approveHours(teacher, request);
      assert.ok(!(await myDay(alice, day)).items.some(row => row.id === record.id));
      assert.deepEqual((await read(mixed, 'needs_check')).items.map(person => person.student_id), [a.id]);
      const restored = await sendForReview(archived, [{ student: a, day }], 'correction');
      await approveHours(teacher, restored);
      assert.equal((await read(restored, 'listed')).total, 1);
      const changed = await sendForReview(archived, [{ student: a, day, hours: '1.0' }], 'correction');
      await approveHours(teacher, changed);
      for (const old of [batch, restored, mixed]) {
        const previous = await read(old, 'credited');
        assert.deepEqual(previous.items.map(person => person.student_id), [a.id]);
        assert.equal(previous.counts.listed, 0);
        assert.match(previous.items[0].note, /其他批次已入账/);
      }
      // 该日整天没有原表行，只有第一版安排覆盖。其他学生和现行版本均不能替本人确定版本。
      for (const target of [mixed, changed]) {
        const omitted = await owner.read(reconciliation(archived, target) + ledgerDay(19) + '&status=uncertain');
        assert.deepEqual(omitted.items.map(person => person.student_id), [a.id, b.id]);
        assert.equal(omitted.counts.needs_check, 0);
        assert.match(omitted.items[0].note, /获批版本 1/);
        assert.match(omitted.items[1].assignments[0], /历史不完整/);
      }
    });

    await t.test('无来源旧账保留原值，不参与查账、导出、当日警告和同键正式入账', async () => {
      const day = ledgerDay(19);
      // 在独立测试库还原新增约束之前已有一条旧记录的升级状态。
      const legacy = await db.$transaction(async tx => {
        await tx.$executeRawUnsafe('ALTER TABLE hour_record DROP CONSTRAINT hour_record_requires_origin');
        const old = await tx.hourRecord.create({ data: { activity_id: activity.id, student_id: b.id,
          service_date: new Date(day), hours: '30.0', version: 1, status: 'current',
          origin_schedule_revision: 1, misconduct_reported: 'none', misconduct_version: 0 } });
        await tx.$executeRawUnsafe('ALTER TABLE hour_record ADD CONSTRAINT hour_record_requires_origin CHECK (num_nonnulls(batch_id, correction_group_id) = 1) NOT VALID');
        return old;
      });
      assert.equal((await myDay(bob, day, true)).total, 0);
      const snapshot = await compareExportRows(db, bob, '/me/hours', { type: 'my_hours' },
        { from_date: day, to_date: day, include_history: true });
      assert.equal(snapshot.total_hours, '0.0');
      const pending = await sendForReview(activity, [{ student: b, day }]);
      assert.equal(pending.warnings.length, 0);
      await approveHours(teacher, pending);
      const visible = await myDay(bob, day, true);
      assert.equal(visible.total, 1);
      assert.equal(visible.total_hours, '2.0');
      assert.equal(visible.items[0].batch_id, pending.id);
      assert.deepEqual(await db.hourRecord.findUniqueOrThrow({ where: { id: legacy.id } }), legacy);
    });

    await t.test('按北京时间核对整日录取交集，跨岗去重，分批、改记和撤销后重读', async () => {
      const day = ledgerDay(5), previous = ledgerDay(6), off = ledgerDay(4);
      const at = (hour, date = day) => date + 'T' + hour + ':00:00+08:00';
      const night = { id: randomUUID(), role: '夜班', starts_at: at('22', previous), ends_at: at('02') };
      const guide = { id: randomUUID(), role: '引导', starts_at: at('09'), ends_at: at('11') };
      const closed = { id: randomUUID(), role: '前夜', starts_at: at('22', previous), ends_at: at('00') };
      const gap = { id: randomUUID(), role: '场间', starts_at: at('05'), ends_at: at('08') };
      const schedule = { schedule_type: 'weekly', duration_start_date: previous, duration_end_date: off,
        weekly_slots: [{ weekday: new Date(off).getUTCDay() || 7, start_time: '09:00', end_time: '11:00', end_day_offset: 0 }],
        excluded_dates: [off], additional_slots: [night, guide].map(({ starts_at, ends_at }) => ({ starts_at, ends_at })) };
      const target = await ledgerActivity(db, o.account_id, '核对调期与跨日', { schedule });
      const activity_id = target.id;
      const original = await db.activityRevision.findFirstOrThrow({ where: { activity_id } });
      const content = { ...original.content, registration_mode: 'batch', allow_multiple_roles: true, allow_multiple_slots: true,
        registration_items: [night, guide, closed, gap].map(item => ({ ...item, capacity: 30, waitlist_capacity: 2 })) };
      await db.activityRevision.update({ where: { activity_id_revision: { activity_id, revision: 1 } }, data: { content } });
      const accounts = Array.from({ length: 27 }, (_, i) => ({
        username: String(8300000000 + i), display_name: '核对' + i,
      }));
      const students = (await seedStudents(db, accounts)).map((student, i) => ({ ...student, account: accounts[i] }));
      const submitted_at = new Date(at('08', previous)), accepted = ['accepted', at('12', previous)];
      const register = (i, item, ...states) => ({
        id: randomUUID(), student_id: students[i].id, activity_id, item_id: item.id, item_label: item.role,
        submitted_at, status: states.at(-1)[0], version: states.length, states,
      });
      const registrations = [
        ...students.slice(0, 20).map((_, i) => register(i, night, accepted)),
        register(19, guide, accepted, ['exited', at('08')], ['accepted', at('10')], ['exited', at('11')]),
        register(20, guide, ['submitted', submitted_at]), register(21, guide, ['waitlisted', submitted_at]),
        register(22, guide, accepted, ['exited', at('09')]), register(23, guide, ['accepted', at('11')]),
        register(24, closed, accepted), register(25, gap, accepted), register(26, night, ['accepted', at('02')]),
      ];
      const history = registrations.flatMap(({ id, states }) => states.map(([status, time], n) => ({
        registration_id: id, status, version: n + 1, submitted_at, changed_at: new Date(time),
      })));
      await db.$transaction([
        db.registration.createMany({ data: registrations.map(({ states, ...row }) => row) }),
        db.registrationHistory.createMany({ data: history }),
      ]);
      const prior = await sendForReview(target, [{ student: students[18], day }]);
      const batch = await preview(owner, target, students.slice(0, 18).map(student => ({ student, day })));
      const path = reconciliation(target, batch);
      const read = async (date = day, params = '') => validate('hour_reconciliation', await owner.read(path + date + params));
      assert.equal((await alice.request(path + day)).status, 403);
      assert.equal((await teacher.request(path + day)).status, 403);
      assert.equal((await bob.request(path + day)).status, 404);
      assert.equal((await owner.request(path.replace(activity_id, other.id) + day)).status, 404);
      assert.equal((await owner.request(path + '2026-02-30')).status, 422);
      assert.equal((await read()).counts.pending, 1);
      await approveHours(teacher, prior);
      await worker.drain();
      const snapshot = () => Promise.all([db.hourRecord.findMany({ where: { activity_id } }),
        db.hourImportBatch.findMany({ where: { activity_id }, orderBy: { id: 'asc' } }),
        db.incident.count(), db.notificationEvent.count(), db.notice.count(), db.auditEvent.count(), db.exportJob.count()]);
      const before = await snapshot();
      const [check, listed, omitted, excluded] = await Promise.all([
        read(), read(day, '&status=listed&page_size=1&page=2'), read(previous), read(off),
      ]);
      assert.deepEqual(check.counts, { listed: 18, credited: 1, pending: 0, needs_check: 1, uncertain: 0 });
      assert.deepEqual(check.items.map(row => row.student_id), [students[19].id]);
      assert.deepEqual(check.items[0].assignments.map(label => label.split(' ')[0]).sort(), ['夜班', '引导']);
      assert.deepEqual([listed.total, listed.items[0].student_id], [18, students[1].id]);
      assert.equal(omitted.total, 21);
      assert.equal(excluded.total, 0);
      assert.match(excluded.basis, /无服务时段/);
      assert.deepEqual(await snapshot(), before);
      const source = (await owner.read('/organizer/activities/' + activity_id + '/hours')).items[0];
      const group = result(await owner.write('POST', groupPath, { reason: '核对错记',
        items: [pair(source, students[19], target, day)] }), 201);
      assert.equal((await read(day, '&status=pending')).items[0].student_id, students[19].id);
      const [racing, approval] = await Promise.all([read(), teacher.write('POST', groupDecision(group), approved(group))]);
      result(approval, 200);
      assert.equal(racing.counts.credited, 1);
      assert.equal(racing.counts.pending + racing.counts.needs_check, 1);
      assert.deepEqual((await read()).items.map(row => row.student_id), [students[18].id]);
      const credited = await read(day, '&status=credited');
      assert.match(credited.items[0].note, /修复组已入账/);
      assert.equal(credited.total, 1);
      const correction = await sendForReview(target, [{ student: students[19], day, hours: '1.0' }], 'correction');
      await approveHours(teacher, correction);
      const corrected = (await owner.read('/organizer/activities/' + activity_id + '/hours')).items[0];
      const revoke = result(await owner.write('POST', '/organizer/hour-records/' + corrected.id + '/void-requests',
        { expected_version: corrected.version, reason: '核实原始表格' }), 201);
      assert.equal((await read()).counts.credited, 1);
      await approveHours(teacher, revoke);
      assert.deepEqual((await read()).items.map(row => row.student_id), [students[18].id, students[19].id]);
      assert.equal((await submit(owner, batch)).status, 'pending_review');
    });

    await t.test('审批在等待账务锁期间失去审核角色时拒绝入账', async () => {
      const day = ledgerDay(14);
      const batch = await sendForReview(activity, [{ student: a, day }]);
      const account = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
      const response = await revokeWhileBlocked(db, account.id, 'reviewer',
        tx => tx.$executeRaw`SELECT key FROM hour_ledger_lock WHERE key = ${'hours/day/' + a.id + '/' + day} FOR UPDATE`,
        () => teacher.write('POST', decision(batch), approved(batch)));
      assert.equal(response.status, 403);
      assert.equal((await myDay(alice, day)).total_hours, '0.0');
      assert.equal((await db.hourImportBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, 'pending_review');
    });

  }, ['student', 'owner', 'other', 'teacher', 'admin']);
});

test('负责人工作簿验证、权限与重试', t => withFlowAccounts(t, async accounts => {
  const { db, sample } = accounts;
  const fixture = await prepareHourPreviewFixture(db, sample);
  await t.test('混合工作簿重复预览保持逐行结果和正式时长一致', () => checkHourPreview(db, fixture));
  await t.test('独立库混合工作簿：HTTP 上传、报告、权限回收和失败重试均不入账', () =>
    checkHourHttp(accounts, fixture));
}));
