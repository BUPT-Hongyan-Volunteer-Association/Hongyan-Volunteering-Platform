import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { browser } from '../api-client.mjs';
import { ledgerActivity, ledgerDay, ledgerWorkbook } from '../hour-ledger-fixture.mjs';
import { cell, row, sheet } from '../hour-workbook-fixture.mjs';
import { pollUntil } from '../poll-until.mjs';
import { students } from './seed.mjs';

function studentWorkbook(invalid) {
  const parts = unzipSync(readFileSync(new URL('../../../../packages/contracts/templates/学生建档导入模板_v1.5.xlsx', import.meta.url)));
  const data = Array.from({ length: 5000 }, (_, i) => {
    const n = i + 2, index = i === 4999 ? 0 : i;
    return row(n, [String(7100000000 + index), invalid && i === 4998 ? '' : '新生' + index, '2026', '0000000001']
      .map((value, col) => cell(String.fromCharCode(65 + col) + n, value)).join(''));
  }).join('');
  const xml = strFromU8(parts[sheet]);
  parts[sheet] = strToU8(xml.replace(/(<x:sheetData>.*?<\/x:row>).*?<\/x:sheetData>/s, (_, header) => header + data + '</x:sheetData>'));
  return Buffer.from(zipSync(parts));
}

function ok(response, status) {
  assert.equal(response.status, status, response.code + ' ' + response.message);
  return response.data;
}

export async function imports({ db, base, staffPassword, report }) {
  const teacher = browser(base), second = browser(base), owner = browser(base);
  await Promise.all([teacher.signIn('demo.teacher', staffPassword), second.signIn('demo.dual', staffPassword),
    owner.signIn('0000000002', '000002', 't1' + randomUUID())]);
  const failures = [];
  async function validate(label, client, upload, path, invalid) {
    const start = performance.now();
    const accepted = ok(await upload(), 202);
    assert.ok(accepted.id);
    const uploadMs = Math.round(performance.now() - start);
    const batch = await pollUntil(async () => ok(await client.request(path + '/' + accepted.id), 200),
      b => b.status !== 'validating', label, 120000);
    const totalMs = performance.now() - start;
    report(label, { batch: accepted.id, uploadStatus: 202, uploadMs, uploadToPreviewMs: Number(totalMs.toFixed(3)),
      status: batch.status, rows: batch.row_count, errors: batch.error_count, skipped: batch.skipped_count,
      warnings: batch.warnings?.length });
    if (totalMs > 60000) failures.push(label + '超过 60 秒');
    assert.equal(batch.status, invalid ? 'invalid' : 'ready');
    assert.deepEqual([batch.row_count, batch.error_count, batch.skipped_count], [5000, Number(invalid), 1]);
    return batch;
  }
  const roster = '/admin/student-imports';
  const rosterBatch = invalid => {
    const bytes = studentWorkbook(invalid);
    return validate('student-' + (invalid ? 'invalid' : 'ready'), teacher, () => teacher.upload(roster, bytes), roster, invalid);
  };
  async function studentImport() {
    await rosterBatch(true);
    const batch = await rosterBatch(false), key = randomUUID();
    const body = { expected_version: batch.version, source_hash: batch.source_hash };
    const commit = () => teacher.write('POST', roster + '/' + batch.id + '/commit', body, key);
    const start = performance.now(), response = await commit();
    const where = { student_no: { startsWith: '71000' } };
    const count = await db.student.count({ where });
    report('student-commit', { status: response.status, code: response.code, elapsedMs: Math.round(performance.now()-start), count });
    ok(response, 200);
    assert.equal(count, 4999);
    assert.deepEqual(await commit(), response);
    assert.equal(await db.student.count({ where }), count);
    const accounts = await db.account.count({ where: { username: { startsWith: '71000' }, must_change_password: true,
      active: true, roles: { some: { role: 'student' } }, student: { isNot: null } } });
    assert.equal(accounts, count);
    report('student-replay', { profiles: count, accountsAndRoles: accounts, replayed: true });
  }
  async function hourImport() {
    const ownerAccount = await db.account.findUniqueOrThrow({ where: { username: '0000000002' } });
    const activity = await ledgerActivity(db, ownerAccount.id, '服务时长验收');
    await students(db, await db.student.count() + 4999);
    const people = await db.student.findMany({ where: { student_no: { startsWith: '82000' } },
      include: { account: { select: { display_name: true } } }, orderBy: { student_no: 'asc' } });
    const entries = people.map((student, i) => ({ student, day: ledgerDay(), hours: i === 0 ? '25.0' : '2.0' }));
    entries.push(entries[0]);
    async function hourBatch(invalid) {
      const bytes = ledgerWorkbook(activity, entries.map((entry, i) => invalid && i === 4998 ? { ...entry, hours: '1.25' } : entry));
      const form = new FormData();
      form.set('mode', 'new'); form.set('schedule_revision', '1');
      form.set('file', new Blob([bytes]), '时长验收.xlsx');
      const path = '/organizer/activities/' + activity.id + '/hour-imports';
      const batch = await validate('hour-' + (invalid ? 'invalid' : 'ready'), owner,
        () => owner.request(path, { method: 'POST', form, key: randomUUID() }), '/hour-imports', invalid);
      assert.ok(batch.warnings.some(w => w.code === 'daily_total_exceeds_24'));
      return batch;
    }
    await hourBatch(true);
    const batch = await hourBatch(false);
    const path = '/hour-imports/' + batch.id, started = performance.now();
    const submitted = await owner.write('POST', path + '/submit', { expected_version: batch.version, source_hash: batch.source_hash });
    report('hour-submit', { status: submitted.status, code: submitted.code, elapsedMs: Math.round(performance.now()-started) });
    const pending = ok(submitted, 200);
    assert.equal(pending.status, 'pending_review');
    const decision = { expected_version: pending.version, decision: 'approved', reason: '已核对补录说明和时长警告',
      warning_snapshot_hash: pending.warning_snapshot_hash };
    const reviewers = [teacher, second], keys = reviewers.map(() => randomUUID());
    const approve = i => reviewers[i].write('POST', '/admin' + path + '/decision', decision, keys[i]);
    const start = performance.now();
    const results = await Promise.all([approve(0), approve(1)]);
    report('concurrent-approval', { statuses: results.map(r => r.status), codes: results.map(r => r.code),
      elapsedMs: Math.round(performance.now()-start) });
    assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
    const winner = results.findIndex(r => r.status === 200);
    assert.deepEqual(await approve(winner), results[winner]);
    const records = await db.hourRecord.findMany({ where: { batch_id: batch.id }, select: { student_id: true, hours: true, status: true } });
    const expected = new Map(entries.map(entry => [entry.student.id, entry.hours]));
    const matched = records.filter(r => expected.get(r.student_id) === r.hours.toFixed(1) && r.status === 'current').length;
    const audits = await db.auditEvent.count({ where: { resource_id: batch.id, action: 'approve' } });
    const distinct = new Set(records.map(r => r.student_id)).size;
    report('hour-reconciliation', { stored: records.length, distinct, matched, audits, replayed: true });
    assert.deepEqual([records.length, distinct, matched, audits], [4999, 4999, 4999, 1]);
  }
  for (const exercise of [hourImport, studentImport]) {
    try { await exercise(); } catch (error) { failures.push(exercise.name + ': ' + error.message); }
  }
  assert.deepEqual(failures, []);
}
