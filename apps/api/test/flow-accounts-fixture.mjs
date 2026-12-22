import { randomUUID } from 'node:crypto';
import { createApp } from '../dist/app.js';
import { Database } from '../dist/database.js';
import { prepareTestDatabase } from './prepare-test-database.mjs';
import { browser } from './api-client.mjs';
import { demoActivities } from '../scripts/demo-scenarios.mjs';

export async function withFlowAccounts(t, exercise, roles = ['student', 'owner', 'other', 'teacher']) {
  const staffPassword = randomUUID();
  const adminPassword = randomUUID();
  const ownerPassword = 't1' + randomUUID(), studentPassword = 't1' + randomUUID();
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: staffPassword, DEMO_ADMIN_PASSWORD: adminPassword });
  let app;
  try {
    app = await createApp();
    await app.listen(0, '127.0.0.1');
    const db = app.get(Database);
    const base = (await app.getUrl()) + '/api/v1';
    const accounts = {
      student: ['0000000001', '000001', studentPassword],
      owner: ['0000000002', '000002', ownerPassword],
      other: ['0000000003', '000003', 't1' + randomUUID()],
      helper: ['0000000004', '000004', 't1' + randomUUID()],
      teacher: ['demo.teacher', staffPassword],
      admin: ['demo.admin', adminPassword],
    };
    const clients = {};
    await Promise.all(roles.map(async role => {
      const client = browser(base);
      await client.signIn(...accounts[role]);
      clients[role] = client;
    }));
    const sample = await db.activity.findUniqueOrThrow({
      where: { activity_code: demoActivities.open.code },
      include: { revisions: true },
    });
    await exercise({ t, app, db, base, ...clients, sample, staffPassword, adminPassword, ownerPassword, studentPassword });
  } finally {
    await app?.close();
  }
}
