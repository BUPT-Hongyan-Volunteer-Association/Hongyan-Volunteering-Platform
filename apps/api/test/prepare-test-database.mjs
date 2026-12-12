import { randomUUID } from 'node:crypto';
import { pollUntil } from './poll-until.mjs';
import { Database } from '../dist/database.js';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const manifest = require.resolve('prisma/package.json');
const cli = resolve(dirname(manifest), require(manifest).bin.prisma);

export async function prepareTestDatabase(t, seedEnvironment, { fullDemo = false } = {}) {
  const originalUrl = process.env.DATABASE_URL;
  const url = new URL(originalUrl);
  const maintenance = new Database();
  const name = 'hy_test_' + randomUUID().replaceAll('-', '');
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
  execFileSync(process.execPath, ['scripts/seed.mjs', ...(fullDemo ? [] : ['--core-activities'])], {
    env: { ...process.env, DEMO_ADMIN_PASSWORD: randomUUID(), ...seedEnvironment },
  });
}

// 仅在确认本请求被当前事务阻塞后撤回角色。提交时同时释放锁，响应返回后恢复测试账号。
export async function revokeWhileBlocked(db, account_id, role, lock, write) {
  let pending;
  const grant = await db.$transaction(async tx => {
    await lock(tx);
    const [{ pid }] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
    pending = write();
    await pollUntil(() => db.$queryRaw`
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
      rows => rows.length > 0, '等待写请求进入锁队列', 3000);
    return tx.roleGrant.delete({ where: { account_id_role: { account_id, role } } });
  });
  try { return await pending; }
  finally { await db.roleGrant.create({ data: grant }); }
}
