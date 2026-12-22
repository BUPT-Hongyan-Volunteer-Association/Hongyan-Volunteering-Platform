import { randomUUID } from 'node:crypto';
import { pollUntil } from './poll-until.mjs';
import { Database } from '../dist/database.js';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const manifest = require.resolve('prisma/package.json');
const cli = resolve(dirname(manifest), require(manifest).bin.prisma);

export async function prepareTestDatabase(t, seedEnvironment, { fullDemo = false, trial = false } = {}) {
  const originalUrl = process.env.DATABASE_URL;
  const url = new URL(originalUrl);
  const maintenance = new Database();
  const name = (trial ? 'hy_trial_' : 'hy_test_') + randomUUID().replaceAll('-', '');
  let created = false;
  t.after(async () => {
    process.env.DATABASE_URL = originalUrl;
    try {
      if (created) await maintenance.$executeRawUnsafe('DROP DATABASE ' + name);
    } finally {
      await maintenance.$disconnect();
    }
  });

  await maintenance.$executeRawUnsafe('CREATE DATABASE ' + name);
  created = true;
  url.pathname = '/' + name;
  process.env.DATABASE_URL = url.href;
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { stdio: 'pipe' });
  if (!trial) execFileSync(process.execPath, ['scripts/seed.mjs', ...(fullDemo ? [] : ['--core-activities'])], {
    env: { ...process.env, HY_DEMO_DATABASE: name, DEMO_ADMIN_PASSWORD: randomUUID(), ...seedEnvironment },
  });
  return name;
}

// 预分配主键，返回顺序与输入名单一致，不依赖数据库返回顺序。
export async function seedStudents(db, rows, { grantRole = false } = {}) {
  const accounts = rows.map(row => ({ id: randomUUID(), ...row }));
  const students = accounts.map(({ id, username }) =>
    ({ id: randomUUID(), account_id: id, student_no: username, version: 1 }));
  await db.$transaction(async tx => {
    await tx.account.createMany({ data: accounts });
    await tx.student.createMany({ data: students });
    if (grantRole) await tx.roleGrant.createMany({
      data: accounts.map(({ id }) => ({ account_id: id, role: 'student' })),
    });
  });
  return students;
}

// 当前事务持锁。确认请求进入等待队列后再变更数据，提交时一并放行。
export async function changeWhileBlocked(db, lock, request, change, expected = 1) {
  let pending;
  const changed = await db.$transaction(async tx => {
    await lock(tx);
    const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
    pending = request();
    await pollUntil(() => db.$queryRaw`
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
      rows => rows.length >= expected, '等待请求进入锁队列', 3000);
    return change(tx);
  });
  return { pending, changed };
}

export async function revokeWhileBlocked(db, account_id, role, lock, write) {
  const { pending, changed: grant } = await changeWhileBlocked(db, lock, write,
    tx => tx.roleGrant.delete({ where: { account_id_role: { account_id, role } } }));
  try { return await pending; }
  finally { await db.roleGrant.create({ data: grant }); }
}
