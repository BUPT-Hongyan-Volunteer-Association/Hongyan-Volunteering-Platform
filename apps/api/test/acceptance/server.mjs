import assert from 'node:assert/strict';
import { cpus, totalmem, platform, release } from 'node:os';
import { createInterface } from 'node:readline';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Logger } from '@nestjs/common';
import { businessFingerprint } from './fingerprint.mjs';
import { createApp } from '../../dist/app.js';

// A launcher can start this same process via SSH. Credentials travel only over its input pipe.
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { databaseUrl, port } = JSON.parse((await lines.next()).value);
assert.match(new URL(databaseUrl).pathname, /^\/hy_test_[a-f0-9]{32}$/);
process.env.DATABASE_URL = databaseUrl;
Logger.overrideLogger(['error', 'warn']);
const app = await createApp();
await app.listen(port, '127.0.0.1');
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const report = data => process.stdout.write('ACCEPTANCE ' + JSON.stringify(data) + '\n');
try {
  report({ businessSha256: businessFingerprint(), base: await app.getUrl() + '/api/v1', os: platform() + ' ' + release(), cpu: cpus()[0]?.model,
    logicalCpus: cpus().length, memoryGiB: totalmem() / 2 ** 30, node: process.version });
  for await (const message of lines) {
    if (message === 'reset') loop.reset();
    if (message === 'stats') report({ eventLoopP95Ms: Math.round(loop.percentile(95) / 1e6),
      eventLoopMaxMs: Math.round(loop.max / 1e6), rssMiB: Math.round(process.memoryUsage().rss / 1048576), peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) });
  }
} finally { await app.close(); }
