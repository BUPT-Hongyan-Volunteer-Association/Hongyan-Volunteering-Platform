// Optional preload for the acceptance API process. Only aggregate stages are printed.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Server } from 'node:http';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import pg from 'pg';

const requests = new AsyncLocalStorage();
const originalEmit = Server.prototype.emit;
Server.prototype.emit = function (event, ...args) {
  if (event !== 'request' || !/\/admin\/student-imports\/[a-f0-9-]+\/commit$/.test(args[0].url))
    return originalEmit.call(this, event, ...args);
  const metrics = { sql: 0, locks: 0, lockQueryMs: 0, hashes: 0, txMs: 0 };
  const start = performance.now(), loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  args[1].once('finish', () => {
    loop.disable();
    console.error(JSON.stringify({ stage: 'student-commit', sql: metrics.sql, lockStatements: metrics.locks,
      hashes: metrics.hashes, hashWindowMs: Math.round((metrics.lastHash ?? 0) - (metrics.firstHash ?? 0)),
      lockQueryMs: Math.round(metrics.lockQueryMs), txMs: Math.round(metrics.txMs),
      httpMs: Math.round(performance.now() - start), eventLoopMaxMs: Math.round(loop.max / 1e6) }));
  });
  return requests.run(metrics, () => originalEmit.call(this, event, ...args));
};
const scrypt = crypto.scrypt;
crypto.scrypt = function (...args) {
  const metrics = requests.getStore();
  if (metrics) {
    metrics.hashes++;
    metrics.firstHash ??= performance.now();
    const done = args.at(-1);
    args[args.length - 1] = (...result) => { metrics.lastHash = performance.now(); done(...result); };
  }
  return scrypt.apply(this, args);
};
syncBuiltinESMExports();
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const start = performance.now(), metrics = requests.getStore();
  const result = query.apply(this, args);
  if (metrics) {
    metrics.sql++;
    const text = String(args[0]?.text ?? args[0]);
    if (/^BEGIN\b/i.test(text)) metrics.txStart = start;
    if (text.includes('pg_advisory_xact_lock') || /FOR UPDATE/.test(text)) {
      metrics.locks++;
      result?.then?.(() => { metrics.lockQueryMs += performance.now() - start; }, () => {});
    }
    if (/^(COMMIT|ROLLBACK)\b/i.test(text) && metrics.txStart)
      result?.then?.(() => { metrics.txMs += performance.now() - metrics.txStart; }, () => {});
  }
  return result;
};
