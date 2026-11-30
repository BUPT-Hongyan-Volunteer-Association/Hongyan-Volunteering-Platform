import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync, strFromU8 } from 'fflate';
import { browser } from '../api-client.mjs';
import { students } from './seed.mjs';

export async function profileExport({ db, base, staffPassword, report, metrics }) {
  await students(db, 20000);
  const client = browser(base);
  await client.signIn('demo.teacher', staffPassword);
  metrics.reset();
  const start = performance.now();
  const job = await client.write('POST', '/exports', { type: 'admin_students' });
  assert.equal(job.status, 202);
  const path = '/exports/' + job.data.id, reads = [];
  let status;
  const deadline = start + 120000;
  do {
    const before = performance.now();
    assert.equal((await client.request('/me')).status, 200);
    reads.push(performance.now() - before);
    const detail = await client.request(path);
    assert.equal(detail.status, 200);
    status = detail.data.status;
    if (status === 'ready' || status === 'failed') break;
    await delay(10);
  } while (performance.now() < deadline);
  assert.equal(status, 'ready');
  const elapsedMs = Math.round(performance.now()-start);
  const stats = await metrics.stats();
  const file = await client.raw(path + '/download');
  assert.equal(file.status, 200);
  const parts = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const xml = parts['xl/worksheets/export.xml'];
  const count = (strFromU8(xml).match(/<row r=/g) ?? []).length;
  assert.equal(count, 20001);
  report('export', { elapsedMs, rowsWithHeader: count, worksheetSha256: createHash('sha256').update(xml).digest('hex'),
    profileReads: reads.length, maxProfileMs: Math.round(Math.max(...reads)), ...stats });
}
