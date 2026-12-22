import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { browser, result, waitForBatch, withFlowAccounts } from './api-client.mjs';
import { approveHours, batchPath, myHours, submitHours } from './hour-http-fixture.mjs';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { PDFDocument } from 'pdf-lib';
import jpeg from 'jpeg-js';
import { strFromU8, strToU8 } from 'fflate';
import { workbook } from './hour-workbook-fixture.mjs';
import { ledgerActivity, ledgerDay, ledgerWorkbook } from './hour-ledger-fixture.mjs';
import { validate } from '../dist/validation.js';

test('现场异常批量登记、撤销、版本与活动权限', t =>
  withFlowAccounts(t, async ({ db, student, owner, other: outsider, teacher, sample, helper }) => {
    const [approved] = sample.revisions;
    const activity_id = approved.activity_id;
    const day = '2026-11-09';
    const schedule = {schedule_type: 'date_range', duration_start_date: day, duration_end_date: day};
    await db.activityRevision.update({where: {activity_id_revision: {activity_id, revision: approved.revision}},
      data: {content: {...approved.content, schedule}}});
    const getStudent = (student_no) => db.student.findUniqueOrThrow({ where: { student_no } });
    const [p1, spare] = await Promise.all(['0000000001', '0000000002'].map(getStudent));
    await db.registration.createMany({ data: [p1, spare].map(({ id: student_id }) => ({
      activity_id, student_id, status: 'accepted',
    })) });
    const path = `/organizer/activities/${activity_id}/incidents`;
    const fields = { service_date: day, kind: 'late', facts: '内部现场记录' };
    const batch = { ...fields, people: [p1, spare].map(p => ({student_id:p.id})) };
    const key = randomUUID();
    assert.equal((await owner.write('POST', path, {...batch, service_date: undefined})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, service_date: '2026-11-08'})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, kind: 'excused'})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, occurred_at: '2026-11-10T00:00:00+08:00'})).status, 422);
    assert.equal((await outsider.write('POST', path, batch)).status, 404);
    assert.equal((await student.write('POST', path, batch)).status, 403);
    const [first,replay] = await Promise.all([owner.write('POST', path, batch, key), owner.write('POST', path, batch, key)]);
    assert.equal(first.status, 201, JSON.stringify(first));
    assert.deepEqual(first, replay);
    assert.equal((await owner.read(path + '?service_date=' + day)).total, 2);
    assert.equal((await owner.read(path + '?service_date=2026-11-08')).total, 0);
    const [one, two] = first.data;
    await db.roleGrant.create({data:{account_id:spare.account_id, role:'reviewer'}});
    assert.equal((await owner.write('POST', '/admin/incidents/' + one.id + '/decision', {
      decision:'confirmed', reason:'自审', expected_version:one.version,
    })).status, 403);
    const own = () => student.request('/me/incidents?view=activity&activity_id=' + activity_id);
    const { data: mine } = await own();
    assert.equal(mine.total, 1);
    const [summary] = mine.items;
    assert.equal(summary.activity_title, approved.content.title);
    assert.equal(summary.activity_code, 'P2026-0001');
    assert.equal(summary.service_date, day);
    assert.equal(summary.facts, '');
    assert.equal((await student.read('/me/incidents')).total, 0);
    assert.equal((await outsider.read('/me/incidents?view=activity')).total, 0);
    assert.equal((await helper.read(path)).items[0].can_edit, false);
    assert.equal((await teacher.read('/admin/incidents?status=pending&activity_id=' + activity_id)).total, 2);
    assert.equal((await owner.write('POST', path, {...batch, people: [batch.people[0], {student_id: randomUUID()}]})).status, 404);
    assert.equal((await owner.read(path)).total, 2);
    const duplicateDay = await owner.write('POST', path, batch);
    assert.equal(duplicateDay.status, 201);
    const target = path + '/' + one.id;
    const edit = { ...fields, facts: '补充核对经过', expected_version: one.version };
    assert.equal((await helper.write('PUT', target, edit)).status, 404);
    const revised = await owner.write('PUT', target, edit);
    assert.equal(revised.data.facts, edit.facts);
    const approve = (row, decision) => teacher.write('POST', '/admin/incidents/' + row.id + '/decision', {
      decision, reason: '已核对', expected_version: row.version,
    });
    assert.equal((await approve(one, 'confirmed')).status, 409);
    assert.equal((await approve(revised.data, 'confirmed')).status, 200);
    assert.equal((await student.read('/me/incidents')).items[0].id, one.id);
    assert.equal((await approve(two, 'rejected')).data.status, 'rejected');
    const [next, racing] = duplicateDay.data;
    assert.equal((await owner.write('DELETE', path + '/' + next.id, {expected_version: next.version})).data.status, 'withdrawn');
    assert.ok((await own()).data.items.some(row => row.id === next.id && row.status === 'withdrawn'));
    const race = await Promise.all([approve(racing, 'rejected'), owner.write('PUT', path + '/' + racing.id, {...edit, expected_version: racing.version})]);
    assert.deepEqual(race.map(r => r.status).sort(), [200,409]);
    const stranger = { student_no: '0000000003', student_name: '同学乙' };
    const unregistered = { ...fields, kind: 'unregistered_participation', people: [stranger] };
    assert.equal((await owner.write('POST', path, {...unregistered, people: [{...stranger, student_name:'错名'}]})).status, 422);
    assert.equal((await owner.write('POST', path, unregistered)).status, 201);
    assert.equal((await outsider.read('/me/incidents?view=activity')).total, 1);
  }, ['student', 'owner', 'other', 'helper', 'teacher']),
);

test('独立上报、核实申诉和关闭态资格', t => withFlowAccounts(t, async accounts => {
  const { db, app, base, owner, other, student, teacher, sample, admin } = accounts;
  const worker = app.get(NoticeWorker);
  const [person, organizer, collaborator] = await Promise.all([student, owner, other].map(client => client.read('/me')));
  const activity = await ledgerActivity(db, organizer.account_id, '现场异常上报');
  const path = '/organizer/activities/' + activity.id;
  const reports = path + '/incidents';
  const day = ledgerDay(), occurred_at = day + 'T12:00:00+08:00';
  const facts = '第三方原始证词，仅供复核';
  const input = { kind: 'other', service_date: day, people: [{student_id: person.student.id}], facts };
  const baseline = await myHours(student);
  assert.equal(baseline.total_hours, '0.0');

  let pending, confirmed;
  await t.test('未报名人员现场补登后可单独上报，同活动协作者仅可看到他人待审摘要', async () => {
    const pick = path + '/participants?purpose=incident';
    assert.equal((await owner.read(pick)).total, 0);
    assert.equal((await owner.write('POST', reports, input)).status, 404);
    result(await owner.write('POST', path + '/incidents', {
      service_date: day, kind: 'unregistered_participation', facts: '现场补登',
      people: [{ student_no: person.student.student_no, student_name: person.display_name }],
    }), 201);
    assert.equal((await owner.read(reports)).total, 1);
    assert.equal((await owner.read(path + '/participants')).total, 0);
    assert.equal((await owner.read(pick + '&student_ids=' + randomUUID())).total, 0);
    assert.deepEqual((await owner.read(pick + '&student_ids=' + person.student.id)).items.map(row => row.student_id), [person.student.id]);
    assert.deepEqual((await owner.read(pick + '&q=' + person.student.student_no)).items.map(row => row.student_id),
      [person.student.id]);
    assert.equal((await owner.read('/organizer/activities/' + sample.id +
      '/participants?purpose=incident&q=0000000004')).items[0].has_active_registration, true);
    assert.equal((await student.write('POST', reports, input)).status, 403);
    assert.equal((await other.write('POST', reports, input)).status, 404);
    const key = randomUUID();
    [pending] = result(await owner.write('POST', reports, input, key), 201);
    assert.equal(pending.status, 'pending');
    assert.deepEqual(result(await owner.write('POST', reports, input, key), 201), [pending]);
    assert.equal((await owner.read(reports)).items[0].id, pending.id);
    const member = { activity_id: activity.id, account_id: collaborator.account_id };
    await db.activityMember.create({ data: { ...member, member_role: 'collaborator' } });
    assert.ok((await other.read(reports)).items.every(row => !row.facts && !row.can_edit));
    const [second] = result(await other.write('POST', reports, { ...input, facts: '另一次现场上报' }), 201);
    const reviewerGrant = { account_id: collaborator.account_id, role: 'reviewer' };
    await db.roleGrant.create({ data: reviewerGrant });
    assert.deepEqual((await other.read(reports + '?scope=managed')).items.filter(row => row.can_edit).map(row => row.id), [second.id]);
    assert.equal((await other.read(reports)).total, 3);
    assert.equal((await other.read(reports + '?scope=all')).total, 3);
    assert.equal((await other.read('/admin/incidents?incident_id=' + pending.id)).total, 1);
    await db.activityMember.delete({ where: { activity_id_account_id: member } });
    assert.equal((await other.request(reports + '?scope=managed')).status, 404);
    assert.equal((await other.write('POST', reports, input)).status, 404);
    assert.equal((await other.request(pick)).status, 404);
    await db.roleGrant.delete({ where: { account_id_role: reviewerGrant } });
    assert.equal((await other.request(reports + '?scope=all')).status, 403);
    assert.equal(result(await teacher.write('POST', '/admin/incidents/' + second.id + '/decision',
      { expected_version: second.version, decision: 'rejected', reason: '经核查事实不成立' }), 200).status, 'rejected');
    assert.equal((await student.read('/me/incidents')).total, 0);
    assert.equal((await teacher.read('/admin/incidents?incident_id=' + pending.id)).total, 1);
  });

  await t.test('并发核实仅确认一次，通知和对本人说明隔离', async () => {
    const decision = '/admin/incidents/' + pending.id + '/decision', key = randomUUID();
    const review = { expected_version: pending.version, decision: 'confirmed', reason: '内部核实意见',
      student_summary: '核实当天提前离场' };
    const reviewers = [teacher, admin];
    const attempts = await Promise.all(reviewers.map(client => client.write('POST', decision, review, key)));
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
    const winner = attempts.findIndex(response => response.status === 200);
    confirmed = result(attempts[winner], 200);
    assert.deepEqual(result(await reviewers[winner].write('POST', decision, review, key), 200), confirmed);
    const own = (await student.read('/me/incidents')).items[0];
    assert.equal(own.id, pending.id);
    assert.equal(own.facts, review.student_summary);
    assert.doesNotMatch(JSON.stringify(own), /第三方原始证词|内部核实意见/);
    assert.equal((await other.read('/me/incidents')).total, 0);
    await worker.drain();
    const notices = '/me/notices?notice_kind=hours_result';
    const inbox = await student.read(notices);
    assert.equal(inbox.total, 1);
    const detail = (await student.read('/me/notices?notice_id=' + inbox.items[0].id)).items[0];
    assert.deepEqual(detail.result_targets, [{ kind: 'incident', id: pending.id }]);
    assert.deepEqual((await student.read('/me/incidents?incident_id=' + pending.id)).items.map(r => r.id), [pending.id]);
    assert.equal((await other.read('/me/incidents?incident_id=' + pending.id)).total, 0);
    assert.equal((await other.read(notices)).total, 0);
    assert.deepEqual(await myHours(student), baseline);
  });

  await t.test('关闭态按角色分页，拒绝写入期间已确认异常的学生仍可报名录取', async () => {
    const eligibility = '/me/eligibility', restrictions = '/admin/restrictions';
    const disabled = { mode: 'off', decision: 'not_enforced' };
    assert.deepEqual(await student.read(eligibility), disabled);
    assert.equal((await teacher.request(eligibility)).status, 403);
    assert.equal((await browser(base).request(eligibility)).status, 401);
    assert.equal((await student.request(restrictions)).status, 403);
    const body = { student_id: person.student.id, incident_id: confirmed.id, rule_version: '1',
      scope: 'all_activities', effective_at: occurred_at, expires_at: new Date().toISOString(), reason: '验证规则关闭' };
    assert.equal((await student.write('POST', restrictions, body)).status, 403);
    assert.equal((await teacher.request(restrictions, { method: 'POST', key: randomUUID(), body, omitCsrf: true })).status, 403);
    assert.equal((await teacher.request(restrictions, { method: 'POST', body })).status, 422);
    for (const reviewer of [teacher, admin]) {
      const denied = await reviewer.write('POST', restrictions, body);
      assert.equal(denied.status, 409);
      assert.equal(denied.code, 'rules_disabled');
      assert.deepEqual(await reviewer.read(restrictions + '?page=2&page_size=3'),
        { mode: 'off', items: [], total: 0, page: 2, page_size: 3 });
    }
    const reg = result(await student.write('POST', '/activities/' + sample.id + '/registrations', {}), 201).items[0];
    const accepted = result(await owner.write('POST', '/organizer/registrations/' + reg.id + '/decision',
      { decision: 'accepted', expected_version: reg.version }), 200);
    assert.equal(accepted.status, 'accepted');
    assert.deepEqual(await student.read(eligibility), disabled);
    assert.deepEqual(await myHours(student), baseline);
  });

  await t.test('撤销类申诉须先撤销原记录，原核实意见与撤销意见可分别溯源', async () => {
    const input = { target_type: 'incident', target_id: confirmed.id, description: '本人请求核实当日情况' };
    assert.equal((await other.write('POST', '/me/appeals', input)).status, 404);
    const appeal = result(await student.write('POST', '/me/appeals', input), 201);
    assert.equal(await db.notificationEvent.count({ where: { resource_id: appeal.id, event_type: 'hours_feedback' } }), 0);
    // 旧版提交异常申诉时已给本活动负责人入队，升级后的 worker 仍须核对反馈类型。
    const oldEvent = await db.notificationEvent.create({ data: {
      event_type: 'hours_feedback', event_key: ['hours_feedback', appeal.id, activity.id, organizer.student.id].join(':'),
      resource_id: appeal.id, activity_id: activity.id, payload: { actor_id: person.account_id,
        student_id: organizer.student.id, title: '有新的活动反馈', body: '该活动收到新的本人记录反馈，请进入活动工作区核实' },
    } });
    await worker.drain();
    assert.equal((await db.notificationEvent.findUniqueOrThrow({ where: { id: oldEvent.id } })).status, 'delivered');
    assert.equal(await db.notice.count({ where: { source_event_id: oldEvent.id } }), 0);
    const resolve = () => teacher.write('POST', '/admin/appeals/' + appeal.id + '/decision', {
      expected_version: appeal.version, decision: 'resolved', resolution_action: 'revoke_incident', reason: '核对现场记录后撤销',
    });
    assert.equal((await resolve()).status, 422);
    const revoke = { expected_version: confirmed.version, reason: '当事人当天已向值班老师报备' };
    result(await teacher.write('POST', '/admin/incidents/' + confirmed.id + '/revoke', revoke), 200);
    const resolved = result(await resolve(), 200);
    const own = (await student.read('/me/appeals?appeal_id=' + appeal.id)).items[0];
    assert.equal(own.target_id, confirmed.id);
    assert.equal(own.resolution, resolved.resolution);
    assert.match(own.resolution, /核对现场记录后撤销/);
    assert.equal((await other.read('/me/appeals?appeal_id=' + appeal.id)).total, 0);
    const [record] = (await teacher.read('/admin/incidents?incident_id=' + confirmed.id)).items;
    assert.equal(record.review_reason, '内部核实意见');
    assert.equal(record.revoke_reason, revoke.reason);
    assert.equal(record.revoked_by, (await teacher.read('/me')).account_id);
    const events = (await teacher.read('/admin/audit-events?resource_id=' + confirmed.id)).items;
    assert.deepEqual(events.map(row => row.action).sort(), ['confirmed', 'revoked', 'submit']);
    assert.equal(events.find(row => row.action === 'revoked').reason, revoke.reason);
    assert.equal((await student.read('/me/incidents')).total, 0);
    assert.equal((await student.read('/me/incidents?view=activity&incident_id=' + confirmed.id)).items[0].status, 'revoked');
    assert.equal((await student.read('/me/eligibility')).decision, 'not_enforced');
    assert.deepEqual(await myHours(student), baseline);
  });

  await t.test('受控证据绑定、逐角色读回、撤回与失权', () => checkEvidence(accounts));
  await t.test('漏记反馈与证据上传共用归档参与和曾公开范围', () => checkAppealEvidenceScope(accounts));
}, ['student', 'owner', 'other', 'helper', 'teacher', 'admin']));

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWMI0BD5DwAC5AGMcr/uwQAAAABJRU5ErkJggg==', 'base64');

function workbookWithPrinterSettings() {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return workbook('', undefined, parts => {
    const insert = (part, before, xml) => { parts[part] = strToU8(strFromU8(parts[part]).replace(before, xml + before)); };
    insert('[Content_Types].xml', '</Types>', '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/>');
    insert('xl/worksheets/_rels/sheet1.xml.rels', '</Relationships>', '<Relationship Id="print" Type="' + rel + '/printerSettings" Target="../printerSettings/printerSettings1.bin"/>');
    insert('xl/worksheets/sheet1.xml', '<x:tableParts', '<x:pageSetup xmlns:r="' + rel + '" r:id="print"/>');
    const settings = Buffer.alloc(220); // Windows DEVMODEW，默认打印设置。
    settings.writeUInt16LE(0x0401, 64);
    settings.writeUInt16LE(settings.length, 68);
    parts['xl/printerSettings/printerSettings1.bin'] = settings;
  });
}
function upload(client, fields, name = '佐证.png', bytes = png, key = randomUUID()) {
  return client.upload('/files', bytes, name, { key, fields });
}
function rejected(response, expected = [403, 404, 422]) {
  assert.ok(expected.includes(response.status), JSON.stringify(response));
}
const fileUrl = id => '/files/' + id + '/download';
async function bytesMatch(client, id, bytes) {
  const response = await client.raw(fileUrl(id));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
}

async function checkEvidence({ db, owner, other, student, teacher, sample, helper: outsider }) {
  const subject = await db.student.findUniqueOrThrow({ where: { student_no: '0000000001' }, include: { account: true } });
  const ownerId = (await owner.read('/me')).account_id;
  const collaboratorId = (await other.read('/me')).account_id;
  const activity = await ledgerActivity(db, ownerId, '附件授权验收');
  const root = '/organizer/activities/' + activity.id;
  const activity_id = activity.id;
  await db.registration.create({ data: { student_id: subject.id, activity_id, status: 'accepted' } });
  const team = await owner.read(root + '/members');
  const joined = result(await owner.write('POST', root + '/members', {
    expected_version: team.version, account_id: collaboratorId, reason: '协助现场记录',
  }), 200);

  const originalScope = { purpose: 'incident_evidence', activity_id };
  const key = randomUUID();
  const original = result(await upload(other, originalScope, '现场原件.png', png, key), 201);
  validate('file_resource', original);
  assert.equal(original.purpose, 'incident_evidence');
  assert.deepEqual(result(await upload(other, originalScope, '现场原件.png', png, key), 201), original);
  result(await upload(other, originalScope, '另一份.png', png, key), 409);
  for (const [name, bytes] of [
    ['错误格式.jpg', png], ['不完整.pdf', Buffer.from('%PDF-1.4')],
    ['超出限制.png', Buffer.alloc(5242881)], ['宏工作簿.xlsx', workbook('', undefined, parts => {
      parts['xl/vbaProject.bin'] = new Uint8Array(1);
    })],
  ]) result(await upload(other, originalScope, name, bytes), 422);
  await bytesMatch(other, original.id, png);
  rejected(await owner.raw(fileUrl(original.id)), [403, 404]);
  assert.equal(await db.auditEvent.count({ where: { resource_type: 'export', resource_id: original.id } }), 0);
  rejected(await upload(student, originalScope));

  const book = ledgerWorkbook(activity, [{ student: subject, day: ledgerDay() }]);
  const evidenceBook = workbookWithPrinterSettings();
  const hours = result(await upload(other, { purpose: 'hours_evidence', activity_id }, '签到表.xlsx', evidenceBook), 201);
  const wrongActivity = result(await upload(owner, { ...originalScope, activity_id: sample.id }), 201);
  const report = { kind: 'other', service_date: ledgerDay(), people: [{ student_id: subject.id, evidence_file_ids: [original.id] }],
    facts: '内部原始记录含第三方称呼' };
  for (const [client, ids] of [[owner, [original.id]], [other, [original.id, hours.id]], [owner, [wrongActivity.id]]]) {
    rejected(await client.write('POST', root + '/incidents', { ...report, people: [{ student_id: subject.id, evidence_file_ids: ids }] }));
  }
  assert.equal(await db.incident.count({ where: { activity_id } }), 0);
  const peer = (await outsider.read('/me')).student;
  await db.registration.create({ data: { student_id: peer.id, activity_id, status: 'accepted' } });
  const peerFile = result(await upload(other, originalScope, '同组人员材料.png'), 201);
  const sharedFile = { ...report, people: [...report.people, {student_id: peer.id, evidence_file_ids: [original.id]}] };
  result(await other.write('POST', root + '/incidents', sharedFile), 422);
  assert.equal(await db.incident.count({where:{activity_id}}), 0);
  report.people.push({student_id: peer.id, evidence_file_ids: [peerFile.id]});
  const reportKey = randomUUID();
  const [incident, peerIncident] = result(await other.write('POST', root + '/incidents', report, reportKey), 201);
  assert.deepEqual(result(await other.write('POST', root + '/incidents', report, reportKey), 201), [incident, peerIncident]);
  assert.deepEqual(peerIncident.evidence_files, [peerFile]);
  assert.deepEqual((await outsider.read('/me/incidents?view=activity')).items.map(r => r.id), [peerIncident.id]);
  rejected(await other.write('POST', root + '/incidents', report));
  assert.deepEqual(incident.evidence_file_ids, [original.id]);
  assert.deepEqual((await owner.read(root + '/incidents')).items[0].evidence_file_ids, []);
  assert.deepEqual((await teacher.read('/admin/incidents?incident_id=' + incident.id)).items[0].evidence_files, [original]);
  for (const client of [other, teacher]) await bytesMatch(client, original.id, png);
  for (const client of [student, outsider, owner]) rejected(await client.raw(fileUrl(original.id)), [403, 404]);

  const batch = result(await other.upload(root + '/hour-imports', book, '导入.xlsx',
    { fields: { mode: 'new', evidence_file_ids: hours.id } }), 202);
  const batchView = await teacher.read('/hour-imports/' + batch.id);
  assert.deepEqual(batchView.evidence_file_ids, [hours.id]);
  assert.deepEqual(batchView.evidence_files, [hours]);
  for (const client of [other, teacher]) await bytesMatch(client, hours.id, evidenceBook);
  rejected(await student.raw(fileUrl(hours.id)), [403, 404]);

  const ready = await waitForBatch(other, batchPath(batch));
  const pending = await submitHours(other, ready);
  assert.deepEqual(pending.evidence_files, [hours]);
  const approved = await approveHours(teacher, pending);
  assert.deepEqual(approved.evidence_files, [hours]);
  const ledger = await student.read('/me/hours');
  const record = ledger.items.find(row => row.activity_id === activity_id);
  assert.ok(record);
  assert.ok(!JSON.stringify(ledger).includes(hours.id));
  for (const [input, scope] of [
    [{ target_type: 'hours', target_id: record.id }, { target_id: record.id }],
    [{ target_type: 'missing_hours', activity_id, service_date: ledgerDay(4) }, { activity_id }],
  ]) {
    const receipt = result(await upload(student, { ...scope, purpose: 'appeal_evidence' }), 201);
    const claim = result(await student.write('POST', '/me/appeals', {
      ...input, description: '复核当日服务时长', evidence_file_ids: [receipt.id],
    }), 201);
    assert.deepEqual((await owner.read(root + '/appeals?appeal_id=' + claim.id)).items[0].evidence_files, [receipt]);
    await bytesMatch(owner, receipt.id, png);
    rejected(await outsider.raw(fileUrl(receipt.id)), [403, 404]);
  }

  const incidentPath = '/admin/incidents/' + incident.id;
  const confirmed = result(await teacher.write('POST', incidentPath + '/decision', {
    expected_version: incident.version, decision: 'confirmed', reason: '核实现场记录',
  }), 200);
  const pdf = await PDFDocument.create();
  pdf.addPage([100, 100]);
  const safeCopy = Buffer.from(await pdf.save());
  const redactedScope = { purpose: 'redacted_evidence', target_id: incident.id, source_file_id: original.id };
  rejected(await upload(other, redactedScope, '处理后.pdf', safeCopy));
  const [separate] = result(await other.write('POST', root + '/incidents', { ...report, people: [{student_id: subject.id}] }), 201);
  rejected(await upload(teacher, { ...redactedScope, target_id: separate.id }, '处理后.pdf', safeCopy));
  const copy = result(await upload(teacher, redactedScope, '处理后.pdf', safeCopy), 201);
  rejected(await student.raw(fileUrl(copy.id)), [403, 404]);
  const publish = (id, version, ids, reason, commandKey = randomUUID()) =>
    teacher.write('PUT', '/admin/incidents/' + id + '/student-evidence', {
      expected_version: version, student_visible_file_ids: ids, reason,
    }, commandKey);
  rejected(await publish(separate.id, separate.version, [copy.id], '跨记录引用'));
  rejected(await publish(incident.id, confirmed.version, [original.id], '原件不能发布'));
  result(await publish(incident.id, incident.version, [copy.id], '旧版本'), 409);
  const publishKey = randomUUID();
  const published = result(await publish(incident.id, confirmed.version, [copy.id], '附件已遮蔽', publishKey), 200);
  assert.deepEqual(result(await publish(incident.id, confirmed.version, [copy.id], '附件已遮蔽', publishKey), 200), published);
  const mine = async () => (await student.read('/me/incidents')).items.find(row => row.id === incident.id);
  const visible = await mine();
  assert.deepEqual(visible.evidence_file_ids, [copy.id]);
  assert.deepEqual(visible.evidence_files, [copy]);
  assert.ok(!JSON.stringify(visible).includes(original.id));
  assert.ok(!JSON.stringify(visible).includes(report.facts));
  await bytesMatch(student, copy.id, safeCopy);
  rejected(await outsider.raw(fileUrl(copy.id)), [403, 404]);

  const jpegBytes = jpeg.encode({ width: 1, height: 1, data: Buffer.from([80, 40, 20, 255]) }).data;
  const appealScope = { purpose: 'appeal_evidence', target_id: incident.id };
  rejected(await upload(outsider, appealScope, '说明.jpg', jpegBytes));
  const ownFile = result(await upload(student, appealScope, '说明.jpg', jpegBytes), 201);
  const appealBody = { target_type: 'incident', target_id: incident.id, description: '申请复核本人的记录' };
  rejected(await student.write('POST', '/me/appeals', { ...appealBody, evidence_file_ids: [copy.id] }));
  const appeal = result(await student.write('POST', '/me/appeals', { ...appealBody, evidence_file_ids: [ownFile.id] }), 201);
  for (const [client, path] of [[student, '/me/appeals'], [teacher, '/admin/appeals']]) {
    const view = (await client.read(path + '?appeal_id=' + appeal.id)).items[0];
    assert.deepEqual(view.evidence_file_ids, [ownFile.id]);
    assert.deepEqual(view.evidence_files, [ownFile]);
    await bytesMatch(client, ownFile.id, jpegBytes);
  }
  for (const client of [owner, outsider]) rejected(await client.raw(fileUrl(ownFile.id)), [403, 404]);

  const next = result(await upload(teacher, redactedScope, '更新副本.pdf', safeCopy), 201);
  const replaced = result(await publish(incident.id, published.version, [next.id], '更新本人副本'), 200);
  rejected(await student.raw(fileUrl(copy.id)), [403, 404]);
  await bytesMatch(student, next.id, safeCopy);
  result(await publish(incident.id, replaced.version, [], ' '), 422);
  result(await publish(incident.id, replaced.version, [], '复核期间撤回附件'), 200);
  const withdrawn = await mine();
  assert.deepEqual(withdrawn.evidence_file_ids, []);
  assert.equal(withdrawn.student_evidence_note, '复核期间撤回附件');
  rejected(await student.raw(fileUrl(next.id)), [403, 404]);
  const events = (await teacher.read('/admin/audit-events?resource_id=' + incident.id)).items;
  const change = events.find(event => event.reason === '复核期间撤回附件');
  assert.ok(change.before.includes(next.id));
  assert.ok(!change.after.includes(next.id));
  assert.equal(events.filter(event => event.reason === '附件已遮蔽').length, 1);

  result(await owner.write('DELETE', root + '/members/' + collaboratorId, {
    expected_version: joined.version, reason: '现场协助结束',
  }), 200);
  for (const file of [original, hours]) rejected(await other.raw(fileUrl(file.id)), [403, 404]);
  rejected(await other.write('POST', root + '/incidents', report, reportKey), [403, 404]);
  await bytesMatch(teacher, original.id, png);
}

async function checkAppealEvidenceScope({ db, owner, student, other, teacher }) {
  const ownerId = (await owner.read('/me')).account_id;
  const person = await student.read('/me');
  const day = ledgerDay();
  const archive = result(await teacher.write('POST', '/admin/historical-activities', {
    title: '历史现场材料核对', owner_account_id: ownerId, location: '档案室', source_description: '签到册',
    starts_at: day + 'T08:00:00+08:00', ends_at: day + 'T18:00:00+08:00',
  }), 201);
  const evidence = (client, activity_id) => upload(client, { purpose: 'appeal_evidence', activity_id });
  const claim = (client, activity_id, evidence_file_ids = []) => client.write('POST', '/me/appeals', {
    target_type: 'missing_hours', activity_id, service_date: day, description: '请核对当日本人参加的服务', evidence_file_ids,
  });
  result(await evidence(student, archive.id), 404);
  result(await claim(student, archive.id), 404);
  const [entry] = result(await owner.write('POST', '/organizer/activities/' + archive.id + '/incidents', {
    service_date: day, kind: 'unregistered_participation', facts: '核对现场签到册',
    people: [{ student_no: person.student.student_no, student_name: person.display_name }],
  }), 201);
  result(await teacher.write('POST', '/admin/incidents/' + entry.id + '/decision', {
    expected_version: entry.version, decision: 'rejected', reason: '临时增援已核实', student_summary: '已核对补录情况，本次未认定违规',
  }), 200);
  const history = (await student.read('/me/incidents?view=activity&activity_id=' + archive.id)).items;
  assert.equal(history[0].facts, '已核对补录情况，本次未认定违规');
  assert.equal((await student.read('/me/incidents?activity_id=' + archive.id)).total, 0);
  const attached = result(await evidence(student, archive.id), 201);
  assert.deepEqual(result(await claim(student, archive.id, [attached.id]), 201).evidence_files, [attached]);
  result(await evidence(other, archive.id), 404);
  result(await claim(other, archive.id, [attached.id]), 404);
  result(await other.request(fileUrl(attached.id)), 404);

  const publicActivity = await ledgerActivity(db, ownerId, '曾公开服务材料核对', {
    schedule: { schedule_type: 'date_range', duration_start_date: day, duration_end_date: ledgerDay(-1) },
  });
  result(await evidence(other, publicActivity.id), 201);
  result(await owner.write('POST', '/organizer/activities/' + publicActivity.id + '/cancel', {
    expected_version: publicActivity.version, reason: '取消后续场次',
  }), 200);
  const retained = result(await evidence(other, publicActivity.id), 201);
  assert.deepEqual(result(await claim(other, publicActivity.id, [retained.id]), 201).evidence_files, [retained]);
}
