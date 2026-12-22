import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localServices } from '../scripts/local.ts';
import { accountArea, readAccounts } from '../scripts/demo-accounts.mjs';

test('已有体验配置只补缺失管理员，重启保留手动凭证', () => {
  const temp = mkdtempSync(join(tmpdir(), 'demo-accounts-'));
  const dir = pathToFileURL(temp + '/'),
    file = new URL('demo-logins.json', dir);
  try {
    const original = readAccounts(dir, { DEMO_STAFF_PASSWORD: 'teacher-fixture' });
    const area = id => accountArea(id, original[id]);
    assert.deepEqual(Object.keys(original).map(area), ['student', 'organizer', 'organizer', 'organizer', 'admin', 'admin']);
    original.custom = { label: '自选负责人', area: 'organizer' };
    assert.equal(area('custom'), 'organizer');
    original['demo.teacher'].password = 'edited-fixture';
    writeFileSync(file, JSON.stringify(original));
    const before = statSync(file, { bigint: true });
    const merged = readAccounts(dir, { DEMO_ADMIN_PASSWORD: 'admin-fixture' });
    assert.deepEqual(merged, {
      ...original,
      'demo.admin': { label: '技术管理员', admin: true, password: 'admin-fixture' },
    });
    const after = statSync(file, { bigint: true });
    assert.notEqual(after.ino, before.ino);
    // Windows uses ACLs to control access to files.
    if (process.platform !== 'win32') assert.equal(Number(after.mode & 0o777n), 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), merged);
    assert.deepEqual(readAccounts(dir, { DEMO_ADMIN_PASSWORD: 'different' }), merged);
    assert.equal(statSync(file, { bigint: true }).mtimeNs, after.mtimeNs);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('开发和试用共用端口覆盖，体验凭证只发往本机', () => {
  const env = { HY_LOCAL_HOST: '::1', PORT: '6100', HY_WEB_PORT: '6101', HY_ADMIN_PORT: '6102', DEMO_LAUNCHER_PORT: '6103' };
  for (const trial of [false, true]) {
    const { api, web, admin, demo } = localServices(trial, env);
    assert.equal(api.url.origin, 'http://[::1]:6100');
    assert.equal(web.url.origin, (trial ? 'https' : 'http') + '://[::1]:6101');
    assert.equal(admin.url.port, '6102');
    assert.equal(demo.url.origin, 'http://[::1]:6103');
  }
  assert.throws(() => localServices(false, { HY_LOCAL_HOST: '0.0.0.0' }), /回环/);
  assert.throws(() => localServices(true, { PORT: '65536' }), /端口/);
});
