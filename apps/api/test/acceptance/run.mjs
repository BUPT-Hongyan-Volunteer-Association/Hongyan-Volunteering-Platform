import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { cpus, totalmem, platform, release } from 'node:os';
import { Database } from '../../dist/database.js';
import { prepareTestDatabase } from '../prepare-test-database.mjs';
import { businessFingerprint } from './fingerprint.mjs';
import { registrations } from './registrations.mjs';

const scenario = process.argv[2] ?? 'smoke';
assert.ok(['smoke', 'regular', 'burst', 'imports', 'exports'].includes(scenario), '请选择 smoke、regular、burst、imports 或 exports');
const staffPassword = randomUUID();
let cleanup, db, child, closed;
const report = (section, values) => console.log(JSON.stringify({ scenario, section, ...values }));
try {
  await prepareTestDatabase({ after(fn) { cleanup = fn; } }, { DEMO_STAFF_PASSWORD: staffPassword });
  db = new Database();
  const [env] = await db.$queryRaw`SELECT current_database() AS database, version() AS postgres`;
  assert.match(env.database, /^hy_test_[a-f0-9]{32}$/);
  report('environment', { ...env, head: execFileSync('git', ['rev-parse','HEAD'], { encoding: 'utf8' }).trim(),
    os: platform() + ' ' + release(), cpu: cpus()[0].model, logicalCpus: cpus().length,
    memoryGiB: totalmem() / 2 ** 30, node: process.version, timestamp: new Date().toISOString() });
  const launcher = process.env.ACCEPTANCE_API_LAUNCHER;
  child = spawn(launcher ?? process.execPath, launcher ? [] : ['test/acceptance/server.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] });
  closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function nextMessage() {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw Error('API 在返回测量信息前退出');
      if (value.startsWith('ACCEPTANCE ')) return JSON.parse(value.slice(11));
      console.error(value);
    }
  }
  child.stdin.write(JSON.stringify({ databaseUrl: process.env.DATABASE_URL, port: Number(process.env.ACCEPTANCE_API_PORT ?? 0) }) + '\n');
  const { base, ...serverEnvironment } = await nextMessage();
  assert.equal(new URL(base).hostname, '127.0.0.1');
  const expectedBusinessSha256 = businessFingerprint();
  report('server-environment', { ...serverEnvironment, expectedBusinessSha256 });
  assert.equal(serverEnvironment.businessSha256, expectedBusinessSha256, 'API 进程加载目录的业务构建与发压端不同');
  const metrics = { reset: () => child.stdin.write('reset\n'), stats: () => { child.stdin.write('stats\n'); return nextMessage(); } };
  if (scenario === 'exports') {
    const { profileExport } = await import('./exports.mjs');
    await profileExport({ db, base, staffPassword, report, metrics });
  } else if (scenario === 'imports') {
    const { imports } = await import('./imports.mjs');
    await imports({ db, base, staffPassword, report });
  } else {
    await registrations({ db, base, scenario, report, metrics });
  }
} finally {
  try {
    if (child) { child.stdin.end(); await closed; }
    await db?.$disconnect();
  } finally {
    await cleanup?.();
  }
}
