import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import jpeg from 'jpeg-js';
import { strFromU8, strToU8 } from 'fflate';
import { browser } from './api-client.mjs';
import { pollUntil } from './poll-until.mjs';
import { workbook } from './hour-workbook-fixture.mjs';
import { ledgerActivity, ledgerDay, ledgerWorkbook } from './hour-ledger-fixture.mjs';
import { validate } from '../dist/validation.js';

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
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) form.set(field, value);
  form.set('file', new Blob([bytes]), name);
  return client.request('/files', { method: 'POST', key, form });
}
function data(response, expected) {
  assert.equal(response.status, expected, JSON.stringify(response));
  return response.data;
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

export async function checkEvidence({ db, base, owner, other, student, teacher, sample }) {
  const subject = await db.student.findUniqueOrThrow({ where: { student_no: '0000000001' }, include: { account: true } });
  const outsider = browser(base);
  await outsider.signIn('0000000004', '000004', 'T1' + randomUUID());
  const ownerId = data(await owner.request('/me'), 200).account_id;
  const collaboratorId = data(await other.request('/me'), 200).account_id;
  const activity = await ledgerActivity(db, ownerId, '附件授权验收');
  const root = '/organizer/activities/' + activity.id;
  const activity_id = activity.id;
  await db.registration.create({ data: { student_id: subject.id, activity_id, status: 'accepted' } });
  const team = data(await owner.request(root + '/members'), 200);
  const joined = data(await owner.write('POST', root + '/members', {
    expected_version: team.version, account_id: collaboratorId, reason: '协助现场记录',
  }), 200);

  const originalScope = { purpose: 'incident_evidence', activity_id };
  const key = randomUUID();
  const original = data(await upload(other, originalScope, '现场原件.png', png, key), 201);
  validate('file_resource', original);
  assert.equal(original.purpose, 'incident_evidence');
  assert.deepEqual(data(await upload(other, originalScope, '现场原件.png', png, key), 201), original);
  data(await upload(other, originalScope, '另一份.png', png, key), 409);
  for (const [name, bytes] of [
    ['错误格式.jpg', png], ['不完整.pdf', Buffer.from('%PDF-1.4')],
    ['超出限制.png', Buffer.alloc(5242881)], ['宏工作簿.xlsx', workbook('', undefined, parts => {
      parts['xl/vbaProject.bin'] = new Uint8Array(1);
    })],
  ]) data(await upload(other, originalScope, name, bytes), 422);
  await bytesMatch(other, original.id, png);
  rejected(await owner.raw(fileUrl(original.id)), [403, 404]);
  assert.equal(await db.auditEvent.count({ where: { resource_type: 'export', resource_id: original.id } }), 0);
  rejected(await upload(student, originalScope));

  const book = ledgerWorkbook(activity, [{ student: subject, day: ledgerDay() }]);
  const evidenceBook = workbookWithPrinterSettings();
  const hours = data(await upload(other, { purpose: 'hours_evidence', activity_id }, '签到表.xlsx', evidenceBook), 201);
  const wrongActivity = data(await upload(owner, { ...originalScope, activity_id: sample.id }), 201);
  const report = { kind: 'other', service_date: ledgerDay(), people: [{ student_id: subject.id, evidence_file_ids: [original.id] }],
    facts: '内部原始记录含第三方称呼' };
  for (const [client, ids] of [[owner, [original.id]], [other, [original.id, hours.id]], [owner, [wrongActivity.id]]]) {
    rejected(await client.write('POST', root + '/incidents', { ...report, people: [{ student_id: subject.id, evidence_file_ids: ids }] }));
  }
  assert.equal(await db.incident.count({ where: { activity_id } }), 0);
  const peer = data(await outsider.request('/me'), 200).student;
  await db.registration.create({ data: { student_id: peer.id, activity_id, status: 'accepted' } });
  const peerFile = data(await upload(other, originalScope, '同组人员材料.png'), 201);
  const sharedFile = { ...report, people: [...report.people, {student_id: peer.id, evidence_file_ids: [original.id]}] };
  data(await other.write('POST', root + '/incidents', sharedFile), 422);
  assert.equal(await db.incident.count({where:{activity_id}}), 0);
  report.people.push({student_id: peer.id, evidence_file_ids: [peerFile.id]});
  const reportKey = randomUUID();
  const [incident, peerIncident] = data(await other.write('POST', root + '/incidents', report, reportKey), 201);
  assert.deepEqual(data(await other.write('POST', root + '/incidents', report, reportKey), 201), [incident, peerIncident]);
  assert.deepEqual(peerIncident.evidence_files, [peerFile]);
  assert.deepEqual(data(await outsider.request('/me/incidents?view=activity'), 200).items.map(r => r.id), [peerIncident.id]);
  rejected(await other.write('POST', root + '/incidents', report));
  assert.deepEqual(incident.evidence_file_ids, [original.id]);
  assert.deepEqual(data(await owner.request(root + '/incidents'), 200).items[0].evidence_file_ids, []);
  assert.deepEqual(data(await teacher.request('/admin/incidents?incident_id=' + incident.id), 200).items[0].evidence_files, [original]);
  for (const client of [other, teacher]) await bytesMatch(client, original.id, png);
  for (const client of [student, outsider, owner]) rejected(await client.raw(fileUrl(original.id)), [403, 404]);

  const batchForm = new FormData();
  batchForm.set('file', new Blob([book]), '导入.xlsx');
  batchForm.set('mode', 'new');
  batchForm.set('evidence_file_ids', hours.id);
  const batch = data(await other.request(root + '/hour-imports', { method: 'POST', key: randomUUID(), form: batchForm }), 202);
  const batchView = data(await teacher.request('/hour-imports/' + batch.id), 200);
  assert.deepEqual(batchView.evidence_file_ids, [hours.id]);
  assert.deepEqual(batchView.evidence_files, [hours]);
  for (const client of [other, teacher]) await bytesMatch(client, hours.id, evidenceBook);
  rejected(await student.raw(fileUrl(hours.id)), [403, 404]);

  const batchPath = '/hour-imports/' + batch.id;
  const ready = await pollUntil(async () => data(await other.request(batchPath), 200),
    row => row.status !== 'validating', '证据批次预览');
  const pending = data(await other.write('POST', batchPath + '/submit', {
    expected_version: ready.version, source_hash: ready.source_hash,
  }), 200);
  assert.deepEqual(pending.evidence_files, [hours]);
  const approved = data(await teacher.write('POST', '/admin' + batchPath + '/decision', {
    expected_version: pending.version, decision: 'approved',
  }), 200);
  assert.deepEqual(approved.evidence_files, [hours]);
  const ledger = data(await student.request('/me/hours'), 200);
  const record = ledger.items.find(row => row.activity_id === activity_id);
  assert.ok(record);
  assert.ok(!JSON.stringify(ledger).includes(hours.id));
  for (const [input, scope] of [
    [{ target_type: 'hours', target_id: record.id }, { target_id: record.id }],
    [{ target_type: 'missing_hours', activity_id, service_date: ledgerDay(4) }, { activity_id }],
  ]) {
    const receipt = data(await upload(student, { ...scope, purpose: 'appeal_evidence' }), 201);
    const claim = data(await student.write('POST', '/me/appeals', {
      ...input, description: '复核当日服务时长', evidence_file_ids: [receipt.id],
    }), 201);
    assert.deepEqual(data(await owner.request(root + '/appeals?appeal_id=' + claim.id), 200).items[0].evidence_files, [receipt]);
    await bytesMatch(owner, receipt.id, png);
    rejected(await outsider.raw(fileUrl(receipt.id)), [403, 404]);
  }

  const incidentPath = '/admin/incidents/' + incident.id;
  const confirmed = data(await teacher.write('POST', incidentPath + '/decision', {
    expected_version: incident.version, decision: 'confirmed', reason: '核实现场记录',
  }), 200);
  const pdf = await PDFDocument.create();
  pdf.addPage([100, 100]);
  const safeCopy = Buffer.from(await pdf.save());
  const redactedScope = { purpose: 'redacted_evidence', target_id: incident.id, source_file_id: original.id };
  rejected(await upload(other, redactedScope, '处理后.pdf', safeCopy));
  const [separate] = data(await other.write('POST', root + '/incidents', { ...report, people: [{student_id: subject.id}] }), 201);
  rejected(await upload(teacher, { ...redactedScope, target_id: separate.id }, '处理后.pdf', safeCopy));
  const copy = data(await upload(teacher, redactedScope, '处理后.pdf', safeCopy), 201);
  rejected(await student.raw(fileUrl(copy.id)), [403, 404]);
  const publish = (id, version, ids, reason, commandKey = randomUUID()) =>
    teacher.write('PUT', '/admin/incidents/' + id + '/student-evidence', {
      expected_version: version, student_visible_file_ids: ids, reason,
    }, commandKey);
  rejected(await publish(separate.id, separate.version, [copy.id], '跨记录引用'));
  rejected(await publish(incident.id, confirmed.version, [original.id], '原件不能发布'));
  data(await publish(incident.id, incident.version, [copy.id], '旧版本'), 409);
  const publishKey = randomUUID();
  const published = data(await publish(incident.id, confirmed.version, [copy.id], '附件已遮蔽', publishKey), 200);
  assert.deepEqual(data(await publish(incident.id, confirmed.version, [copy.id], '附件已遮蔽', publishKey), 200), published);
  const mine = async () => data(await student.request('/me/incidents'), 200).items.find(row => row.id === incident.id);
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
  const ownFile = data(await upload(student, appealScope, '说明.jpg', jpegBytes), 201);
  const appealBody = { target_type: 'incident', target_id: incident.id, description: '申请复核本人的记录' };
  rejected(await student.write('POST', '/me/appeals', { ...appealBody, evidence_file_ids: [copy.id] }));
  const appeal = data(await student.write('POST', '/me/appeals', { ...appealBody, evidence_file_ids: [ownFile.id] }), 201);
  for (const [client, path] of [[student, '/me/appeals'], [teacher, '/admin/appeals']]) {
    const view = data(await client.request(path + '?appeal_id=' + appeal.id), 200).items[0];
    assert.deepEqual(view.evidence_file_ids, [ownFile.id]);
    assert.deepEqual(view.evidence_files, [ownFile]);
    await bytesMatch(client, ownFile.id, jpegBytes);
  }
  for (const client of [owner, outsider]) rejected(await client.raw(fileUrl(ownFile.id)), [403, 404]);

  const next = data(await upload(teacher, redactedScope, '更新副本.pdf', safeCopy), 201);
  const replaced = data(await publish(incident.id, published.version, [next.id], '更新本人副本'), 200);
  rejected(await student.raw(fileUrl(copy.id)), [403, 404]);
  await bytesMatch(student, next.id, safeCopy);
  data(await publish(incident.id, replaced.version, [], ' '), 422);
  data(await publish(incident.id, replaced.version, [], '复核期间撤回附件'), 200);
  const withdrawn = await mine();
  assert.deepEqual(withdrawn.evidence_file_ids, []);
  assert.equal(withdrawn.student_evidence_note, '复核期间撤回附件');
  rejected(await student.raw(fileUrl(next.id)), [403, 404]);
  const events = data(await teacher.request('/admin/audit-events?resource_id=' + incident.id), 200).items;
  const change = events.find(event => event.reason === '复核期间撤回附件');
  assert.ok(change.before.includes(next.id));
  assert.ok(!change.after.includes(next.id));
  assert.equal(events.filter(event => event.reason === '附件已遮蔽').length, 1);

  data(await owner.write('DELETE', root + '/members/' + collaboratorId, {
    expected_version: joined.version, reason: '现场协助结束',
  }), 200);
  for (const file of [original, hours]) rejected(await other.raw(fileUrl(file.id)), [403, 404]);
  rejected(await other.write('POST', root + '/incidents', report, reportKey), [403, 404]);
  await bytesMatch(teacher, original.id, png);
}

export async function checkAppealEvidenceScope({ db, owner, student, other, teacher }) {
  const ownerId = data(await owner.request('/me'), 200).account_id;
  const person = data(await student.request('/me'), 200);
  const day = ledgerDay();
  const archive = data(await teacher.write('POST', '/admin/historical-activities', {
    title: '历史现场材料核对', owner_account_id: ownerId, location: '档案室', source_description: '签到册',
    starts_at: day + 'T08:00:00+08:00', ends_at: day + 'T18:00:00+08:00',
  }), 201);
  const evidence = (client, activity_id) => upload(client, { purpose: 'appeal_evidence', activity_id });
  const claim = (client, activity_id, evidence_file_ids = []) => client.write('POST', '/me/appeals', {
    target_type: 'missing_hours', activity_id, service_date: day, description: '请核对当日本人参加的服务', evidence_file_ids,
  });
  data(await evidence(student, archive.id), 404);
  data(await claim(student, archive.id), 404);
  const [entry] = data(await owner.write('POST', '/organizer/activities/' + archive.id + '/incidents', {
    service_date: day, kind: 'unregistered_participation', facts: '核对现场签到册',
    people: [{ student_no: person.student.student_no, student_name: person.display_name }],
  }), 201);
  data(await teacher.write('POST', '/admin/incidents/' + entry.id + '/decision', {
    expected_version: entry.version, decision: 'rejected', reason: '临时增援已核实', student_summary: '已核对补录情况，本次未认定违规',
  }), 200);
  const history = data(await student.request('/me/incidents?view=activity&activity_id=' + archive.id), 200).items;
  assert.equal(history[0].facts, '已核对补录情况，本次未认定违规');
  assert.equal(data(await student.request('/me/incidents?activity_id=' + archive.id), 200).total, 0);
  const attached = data(await evidence(student, archive.id), 201);
  assert.deepEqual(data(await claim(student, archive.id, [attached.id]), 201).evidence_files, [attached]);
  data(await evidence(other, archive.id), 404);
  data(await claim(other, archive.id, [attached.id]), 404);
  data(await other.request(fileUrl(attached.id)), 404);

  const publicActivity = await ledgerActivity(db, ownerId, '曾公开服务材料核对', {
    schedule: { schedule_type: 'date_range', duration_start_date: day, duration_end_date: ledgerDay(-1) },
  });
  data(await evidence(other, publicActivity.id), 201);
  data(await owner.write('POST', '/organizer/activities/' + publicActivity.id + '/cancel', {
    expected_version: publicActivity.version, reason: '取消后续场次',
  }), 200);
  const retained = data(await evidence(other, publicActivity.id), 201);
  assert.deepEqual(data(await claim(other, publicActivity.id, [retained.id]), 201).evidence_files, [retained]);
}
