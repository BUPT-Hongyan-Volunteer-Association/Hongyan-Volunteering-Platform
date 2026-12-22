import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../dist/app.js';
import { Database } from '../dist/database.js';
import { prepareTestDatabase } from './prepare-test-database.mjs';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import { pollUntil } from './poll-until.mjs';

export const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function result(response, expected = 200) {
  assert.equal(response.status, expected, response.message ?? response.code);
  return response.data;
}

export function waitForBatch(client, path, timeout) {
  return pollUntil(() => client.read(path), batch => batch.status !== 'validating', path, timeout);
}

export function browser(base) {
  let cookie = '',
    csrf = '';
  async function request(path, { method = 'GET', body, key, form, omitCsrf = false, csrfToken = csrf } = {}) {
    const headers = { Cookie: cookie };
    if (!omitCsrf) headers['X-CSRF-Token'] = csrfToken;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(base + path, { method, headers, body: form ?? JSON.stringify(body) });
    const fresh = response.headers.get('set-cookie');
    if (fresh) cookie = fresh.split(';')[0];
    const payload = await response.json();
    if (path === '/auth/csrf' && response.ok) csrf = payload.data.csrf_token;
    return { ...payload, status: response.status };
  }
  async function signIn(username, password, newPassword) {
    await request('/auth/csrf');
    const login = await request('/auth/login', { method: 'POST', body: { username, password } });
    result(login, 200);
    await request('/auth/csrf');
    if (newPassword) {
      assert.equal((await request('/me')).code, 'password_change_required');
      result(await request('/auth/change-password', {
        method: 'POST',
        body: { current_password: password, new_password: newPassword },
      }), 200);
      await request('/auth/csrf');
    }
    return login;
  }
  function upload(path, bytes, filename, { key = randomUUID(), fields = {}, type, ...options } = {}) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    form.set('file', new Blob([bytes], { type }), filename);
    return request(path, { method: 'POST', key, form, ...options });
  }
  // 成功读取统一核对 HTTP 200，拒绝和异常场景用 request 检查原始状态与错误详情。
  const read = async path => result(await request(path));
  const write = (method, path, body, key = randomUUID()) => request(path, { method, body, key });
  const raw = (path, options = {}) =>
    fetch(base + path, {
      ...options,
      headers: {
        Cookie: cookie,
        'X-CSRF-Token': csrf,
        ...options.headers,
      },
    });
  return { request, signIn, read, write, raw, upload };
}

export async function withFlowAccounts(t, exercise, roles = ['student', 'owner', 'other', 'teacher']) {
  const staffPassword = randomUUID();
  const adminPassword = randomUUID();
  const ownerPassword = 't1' + randomUUID(), studentPassword = 't1' + randomUUID();
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: staffPassword, DEMO_ADMIN_PASSWORD: adminPassword });
  const app = await createApp();
  try {
    await app.listen(0, '127.0.0.1');
    const db = app.get(Database);
    const base = (await app.getUrl()) + '/api/v1';
    const accounts = {
      student: ['0000000001', '000001', studentPassword],
      owner: ['0000000002', '000002', ownerPassword],
      other: ['0000000003', '000003', 't1' + randomUUID()],
      helper: ['0000000004', '000004', 't1' + randomUUID()],
      teacher: ['demo.teacher', staffPassword],
      dual: ['demo.dual', staffPassword],
      admin: ['demo.admin', adminPassword],
    };
    // 每次新建独立会话。已改密或待发放的账号由对应场景显式登录。
    async function newSession(role) {
      const client = browser(base);
      await client.signIn(...accounts[role]);
      return client;
    }
    const clients = {};
    await Promise.all(roles.map(async role => { clients[role] = await newSession(role); }));
    const sample = await db.activity.findUniqueOrThrow({
      where: { activity_code: demoActivities.open.code },
      include: { revisions: true },
    });
    await exercise({
      t, app, db, base, newSession, ...clients, sample, staffPassword, adminPassword, ownerPassword, studentPassword,
    });
  } finally {
    await app.close();
  }
}
