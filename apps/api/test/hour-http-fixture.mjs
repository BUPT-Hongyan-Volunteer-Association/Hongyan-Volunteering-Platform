import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { result, waitForBatch } from './api-client.mjs';
import { ledgerWorkbook } from './hour-ledger-fixture.mjs';
import { revokeWhileBlocked } from './prepare-test-database.mjs';
import { strFromU8, unzipSync } from 'fflate';
import { validate } from '../dist/validation.js';

export const hourImports = activityId => '/organizer/activities/' + activityId + '/hour-imports';
export const batchPath = batch => '/hour-imports/' + batch.id;

export async function previewHours(client, activity, rows, mode = 'new', revision) {
  const fields = { mode };
  if (revision) fields.schedule_revision = String(revision);
  const bytes = ledgerWorkbook(activity, rows);
  const uploaded = result(await client.upload(hourImports(activity.id), bytes, '结算验收.xlsx', { fields }), 202);
  return waitForBatch(client, batchPath(uploaded), 4000);
}

export async function submitHours(client, batch) {
  return result(await client.write('POST', batchPath(batch) + '/submit',
    { expected_version: batch.version, source_hash: batch.source_hash }), 200);
}

export async function approveHours(client, batch) {
  return result(await client.write('POST', '/admin' + batchPath(batch) + '/decision',
    { expected_version: batch.version, decision: 'approved' }), 200);
}

export async function myHours(client, extra = '') {
  return validate('hour_record_page', await client.read('/me/hours' + extra));
}

async function errorReport(client, file) {
  const response = await client.raw('/files/' + file.id + '/download');
  assert.equal(response.status, 200);
  const parts = unzipSync(new Uint8Array(await response.arrayBuffer()));
  return strFromU8(parts['xl/worksheets/errors.xml']);
}

export async function checkHourHttp({ db, owner, other, student, teacher }, fixture) {
  const { activityId, bytes, fixed, ownerId, legacyWorkbook, combinedErrors, mixedKeyErrors, extraCellsWorkbook } = fixture;
  const collection = hourImports(activityId);
  const before = await db.hourRecord.findMany();
  const upload = (client, data, { fields, ...options } = {}) => {
    const defaults = fields?.mode === 'correction' ? {} : { mode: 'new', schedule_revision: '1' };
    return client.upload(collection, data, '合成预览.xlsx', { fields: { ...defaults, ...fields }, ...options });
  };
  async function settled(batch, status) {
    const value = await waitForBatch(owner, batchPath(batch));
    assert.equal(value.status, status, value.error_message);
    return validate('hour_batch', value);
  }
  async function preview(data, status, fields) {
    const accepted = result(await upload(owner, data, { fields }), 202);
    return settled(accepted, status);
  }
  const retry = (batch, key, version = batch.version) =>
    owner.write('POST', batchPath(batch) + '/retry', { expected_version: version }, key);

  // 未授权的超限请求应在文件解析前被拒绝。
  const oversized = Buffer.alloc(5243000);
  result(await upload(student, oversized), 403);
  result(await upload(other, oversized), 404);
  result(await upload(owner, bytes, { csrfToken: 'invalid' }), 403);
  result(await upload(owner, Buffer.alloc(5242881)), 422);
  result(await upload(owner, oversized), 422);

  const key = randomUUID();
  const accepted = result(await upload(owner, bytes, { key }), 202);
  assert.equal(accepted.status, 'validating');
  assert.equal(accepted.source_file_name, '合成预览.xlsx');
  validate('hour_batch', accepted);
  assert.deepEqual(result(await upload(owner, bytes, { key }), 202), accepted);
  result(await upload(owner, fixed, { key }), 409);
  const sourceUrl = '/files/' + accepted.source_file_id + '/download';
  assert.equal((await teacher.raw(sourceUrl)).status, 200);
  const detail = await settled(accepted, 'invalid'), path = batchPath(detail);
  assert.deepEqual([detail.row_count, detail.error_count, detail.skipped_count, detail.projected_delta_hours], [4, 1, 1, '9.0']);
  assert.equal(detail.warnings[0].projected_daily_hours, '25.0');
  const page = await owner.read(path + '/rows?page=2&page_size=1&action=add');
  assert.deepEqual([page.total, page.items[0].row_number], [2, 804]);
  assert.equal((await owner.read(path + '/rows?misconduct_requires_review=true')).total, 1);
  assert.equal((await owner.read(path)).projected_delta_hours, '9.0');
  assert.equal((await owner.read(collection + '?status=invalid')).total, 1);
  result(await retry(detail), 409);
  const report = await teacher.read(path + '/error-report');
  validate('file_resource', report);
  const download = '/files/' + report.id + '/download';
  const xml = await errorReport(owner, report);
  assert.match(xml, />202</);
  assert.match(xml, />credited_hours</);
  assert.doesNotMatch(xml, /000000000[123]/);
  assert.equal(detail.source_file_id, accepted.source_file_id);
  for (const target of [path, path + '/rows', path + '/error-report', download, sourceUrl]) {
    assert.equal((await other.raw(target)).status, 404);
    assert.equal((await student.raw(target)).status, 403);
  }
  const original = await owner.raw(sourceUrl);
  assert.equal(original.status, 200);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);

  let failed;
  await db.$executeRaw`ALTER TABLE hour_record RENAME TO test_only_unavailable_hour_record`;
  try {
    failed = await preview(fixed, 'failed', { previous_batch_id: detail.id });
    assert.equal((await owner.read(batchPath(failed) + '/rows')).total, 0);
  } finally {
    await db.$executeRaw`ALTER TABLE test_only_unavailable_hour_record RENAME TO hour_record`;
  }
  const retryKey = randomUUID();
  result(await retry(failed, randomUUID(), failed.version - 1), 409);
  const blocked = await revokeWhileBlocked(db, ownerId, 'organizer',
    tx => tx.$executeRaw`SELECT id FROM hour_import_batch WHERE id = ${failed.id}::uuid FOR UPDATE`,
    () => retry(failed, retryKey));
  result(blocked, 403);
  assert.deepEqual(await settled(failed, 'failed'), failed);
  const replay = await Promise.all([retry(failed, retryKey), retry(failed, retryKey)]);
  assert.deepEqual(result(replay[0], 202), result(replay[1], 202));
  const ready = await settled(failed, 'ready');
  assert.equal(ready.previous_batch_id, detail.id);
  assert.equal(ready.retry_count, 1);
  assert.equal(ready.source_file_id, failed.source_file_id);
  assert.equal(ready.source_hash, failed.source_hash);
  assert.equal(ready.valid_count, 3);
  assert.equal(ready.projected_delta_hours, '10.2');
  result(await owner.request(batchPath(ready) + '/error-report'), 404);
  result(await retry(ready), 409);
  assert.equal((await owner.read(collection)).total, 2);

  // 更正没有匹配记录时保留该行的违纪标记。
  const mixed = await preview(fixed, 'invalid', { mode: 'correction' });
  const flagged = await owner.read(batchPath(mixed) + '/rows?misconduct_requires_review=true');
  assert.deepEqual(flagged.items.map(row => [row.row_number, row.action]), [[804, 'error']]);
  assert.equal(mixed.misconduct_review_required_count, flagged.total);
  assert.equal(mixed.projected_delta_hours, '0.0');

  const combinedBatch = await preview(combinedErrors(), 'invalid');
  assert.deepEqual([combinedBatch.error_count, combinedBatch.misconduct_review_required_count, combinedBatch.projected_delta_hours],
    [2, 1, '0.0']);
  assert.deepEqual(combinedBatch.warnings.map(warning => [warning.code, warning.row_numbers]), [['exceeds_planned_hours', [804]]]);
  const combinedPath = batchPath(combinedBatch);
  const awaiting = await owner.read(combinedPath + '/rows?misconduct_requires_review=true');
  assert.deepEqual(awaiting.items.map(row => [row.row_number, row.raw_values.credited_hours, row.errors[0].field]), [[202, '1.25', 'credited_hours']]);
  const fields = await owner.read(combinedPath + '/rows?action=error');
  assert.deepEqual(fields.items[1].errors.map(issue => [issue.row, issue.field]), [[804, 'misconduct_reported'], [804, 'remark']]);

  const keyedBatch = await preview(mixedKeyErrors(), 'invalid');
  assert.deepEqual([keyedBatch.valid_count, keyedBatch.skipped_count, keyedBatch.error_count,
    keyedBatch.misconduct_review_required_count, keyedBatch.projected_delta_hours], [1, 0, 3, 1, '4.0']);
  const keyedPath = batchPath(keyedBatch) + '/rows';
  const validPage = await owner.read(keyedPath + '?action=add');
  assert.deepEqual(validPage.items.map(r => [r.row_number, r.delta_hours]), [[3, '4.0']]);
  const reviewPage = await owner.read(keyedPath + '?action=error&misconduct_requires_review=true');
  assert.deepEqual(reviewPage.items.map(r => [r.row_number, r.remark]), [[804, '新上报事实']]);

  const extraBatch = await preview(extraCellsWorkbook(), 'invalid');
  const extraReport = await owner.read(batchPath(extraBatch) + '/error-report');
  const extraXml = await errorReport(owner, extraReport);
  assert.deepEqual([...extraXml.matchAll(/<t>([^<>]*)<\/t>/g)].slice(3).map(match => match[1]),
    ['202', 'H202', '未知列存在数据', '804', 'H804', '未知列存在数据',
      '804', 'credited_hours', '须为 0.1–999.9 的数值，最多一位小数']);
  assert.deepEqual([extraBatch.row_count, extraBatch.error_count, extraBatch.valid_count, extraBatch.projected_delta_hours],
    [3, 2, 1, '2.0']);
  const validRows = await owner.read(batchPath(extraBatch) + '/rows?action=add');
  assert.deepEqual(validRows.items.map(row => row.row_number), [805]);

  // 恰好 5 MiB 必须获受理，随后才由工作线程报告工作簿内容错误。
  const invalid = await preview(Buffer.alloc(5242880), 'invalid');
  assert.match(invalid.error_message, /修正后重新上传/);
  result(await retry(invalid), 409);

  const legacy = await preview(legacyWorkbook(5000), 'ready');
  assert.deepEqual([legacy.template_structure, legacy.row_count, legacy.valid_count, legacy.skipped_count, legacy.projected_delta_hours],
    ['legacy_hours_6', 5000, 2, 4998, '3.2']);
  const lastPage = await owner.read(batchPath(legacy) + '/rows?page=50&page_size=100');
  assert.equal(lastPage.total, 5000);
  assert.equal(lastPage.items.length, 100);
  const lastRow = lastPage.items.at(-1);
  assert.deepEqual([lastRow.row_number, lastRow.action, lastRow.misconduct_reported, lastRow.bound_schedule_revision],
    [5001, 'add', 'not_provided', 1]);
  const over = await preview(legacyWorkbook(5001), 'invalid');
  const overPath = batchPath(over);
  assert.equal((await owner.read(overPath + '/rows')).total, 0);
  const overReport = await owner.read(overPath + '/error-report');
  const overXml = await errorReport(owner, overReport);
  assert.match(overXml, />5002</);
  assert.match(overXml, /超过 5000 条非空记录/);
  assert.deepEqual(await db.hourRecord.findMany(), before);

  const replacement = (await other.read('/me')).account_id;
  await db.activityMember.update({
    where: { activity_id_account_id: { activity_id: activityId, account_id: ownerId } },
    data: { account_id: replacement },
  });
  assert.equal((await owner.raw(download)).status, 404);
  result(await upload(owner, bytes, { key }), 404);
  result(await retry(ready, retryKey), 404);
}
