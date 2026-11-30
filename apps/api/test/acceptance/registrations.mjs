import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { browser } from '../api-client.mjs';
import { students, activities } from './seed.mjs';

const profiles = {
  smoke: { users: 10, students: 40, activities: 24, history: 80, seconds: 2, rate: 10 },
  regular: { users: 200, students: 5000, activities: 500, history: 100000, seconds: 600, rate: 50 },
  burst: { users: 3000, students: 5000, activities: 500, history: 100000, seconds: 60, rate: 200 },
};
function percentile(values, q) {
  return values.length ? [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1] : null;
}
async function concurrent(count, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < count) await work(next++);
  }));
}

export async function registrations({ db, base, scenario, report, metrics: apiMetrics }) {
  const config = profiles[scenario], burst = scenario === 'burst';
  const hotCount = burst ? 4 : Math.ceil(config.seconds * config.rate / (10 * config.users));
  const { people, password } = await students(db, config.students);
  const rows = await activities(db, config.activities, hotCount, config.history, people);
  const counts = await Promise.all([db.student.count(), db.activity.count(), db.registration.count()]);
  assert.deepEqual(counts, [config.students, config.activities, config.history]);
  const clients = Array.from({ length: config.users }, () => browser(base));
  await concurrent(clients.length, 8, i => clients[i].signIn(people[i].student_no, password));
  report('dataset', { ...config, counts, authenticated: clients.length, hotActivities: hotCount });
  const busy = new Set(), pending = new Set(), expected = new Map(), retries = [];
  const latency = { list: [], detail: [], registration: [] }, errors = {}, dispatch = [], arrivals = [];
  const planned = config.rate * config.seconds;
  const lockSamples = [];
  let polling = false, dropped = 0, confirmedWrites = 0;
  const monitor = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const [sample] = await db.$queryRaw`SELECT count(*)::int AS blocked
        FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query ILIKE '%FROM activity WHERE id=%FOR UPDATE%'`;
      lockSamples.push(sample.blocked);
    } finally { polling = false; }
  }, 250);
  const errorCount = code => { errors[code] = (errors[code] ?? 0) + 1; };
  apiMetrics.reset();
  const start = performance.now();
  async function send(n, kind, user, activity) {
    const began = performance.now();
    try {
      const client = clients[user];
      const path = '/activities/' + activity.id;
      const body = { published_revision: 1 }, key = randomUUID();
      const response = kind === 'registration' ? await client.write('POST', path + '/registrations', body, key)
        : await client.request(kind === 'list' ? '/activities?page=' + (1 + Math.floor(n / 10) % Math.ceil((counts[1] - 1) / 20)) : path);
      if (response.status !== (kind === 'registration' ? 201 : 200)) {
        errorCount(response.status + '/' + response.code);
      } else if (kind === 'registration') {
        const id = response.data.items[0].id;
        confirmedWrites++;
        expected.set(people[user].id + '/' + activity.id, id);
        if (retries.length < 200) retries.push({ client, path: path + '/registrations', key, body, response });
      } else if (kind === 'detail') {
        assert.equal(response.data.id, activity.id);
      } else {
        assert.ok(response.data.items.length > 0);
      }
    } catch (err) {
      errorCount(err.name);
    } finally {
      latency[kind].push(performance.now() - began);
      busy.delete(user);
    }
  }
  try {
    for (let n = 0; n < planned; n++) {
      const due = start + n * 1000 / config.rate;
      const wait = due - performance.now();
      if (wait > 0) await delay(wait);
      const writeIndex = Math.floor(n / 10);
      const kind = burst || n % 10 === 9 ? 'registration' : n % 10 < 5 ? 'list' : 'detail';
      // Each user gets one turn per cycle. Rotate the ten request types between cycles.
      const user = burst ? n % config.users : (n % config.users + Math.floor(n / config.users) % 10) % config.users;
      const hot = burst ? (Math.floor(n / config.users) + user) % 4 : Math.floor(writeIndex / config.users);
      const activity = rows[kind === 'registration' ? hot : n % rows.length];
      if (busy.has(user) || performance.now() >= start + config.seconds * 1000) { dropped++; continue; }
      busy.add(user);
      const issued = performance.now();
      arrivals.push(issued - start);
      dispatch.push(issued - due);
      const task = send(n, kind, user, activity);
      pending.add(task);
      task.finally(() => pending.delete(task));
    }
    await Promise.all(pending);
  } finally {
    clearInterval(monitor);
    while (polling) await delay(10);
  }
  const elapsedMs = performance.now() - start;
  const server = await apiMetrics.stats();
  const metrics = Object.fromEntries(Object.entries(latency).map(([kind, times]) => [
    kind, { requests: times.length, p95Ms: times.length ? Number(percentile(times, 0.95).toFixed(3)) : null, maxMs: times.length ? Math.round(Math.max(...times)) : null },
  ]));
  const buckets = Array(config.seconds).fill(0);
  for (const arrival of arrivals) buckets[Math.min(config.seconds - 1, Math.floor(arrival / 1000))]++;
  const unexpected = Object.values(errors).reduce((a, b) => a + b, 0);
  report('load', { planned, dispatched: arrivals.length, dropped, errors, unexpected,
    perSecondMin: Math.min(...buckets), perSecondMax: Math.max(...buckets), dispatchedRps: arrivals.length / config.seconds,
    elapsedIncludingDrainMs: Math.round(elapsedMs), dispatchLagP95Ms: percentile(dispatch, 0.95),
    ...metrics, activityLockWaiterSamples: lockSamples.length, activityLockWaitersP95: percentile(lockSamples, 0.95),
    activityLockWaitersMax: Math.max(0, ...lockSamples), ...server });
  const retryStarted = performance.now();
  await concurrent(retries.length, 8, async i => {
    const { client, path, body, key, response } = retries[i];
    assert.deepEqual(await client.write('POST', path, body, key), response);
  });
  const hotIds = rows.slice(0, hotCount).map(a => a.id);
  const stored = await db.registration.findMany({ where: { activity_id: { in: hotIds } },
    select: { id: true, student_id: true, activity_id: true, version: true, status: true,
      history: { select: { version: true, status: true } } },
  });
  const retryMs = Math.round(performance.now() - retryStarted);
  const distinct = new Set(stored.map(r => r.student_id + '/' + r.activity_id)).size;
  const mismatched = stored.filter(r => expected.get(r.student_id + '/' + r.activity_id) !== r.id
    || r.status !== 'submitted' || r.version !== 1 || r.history.length !== 1
    || r.history[0].version !== 1 || r.history[0].status !== 'submitted').length;
  const finalCount = await db.registration.count();
  report('reconciliation', { confirmedRelations: expected.size, stored: stored.length, distinct, mismatched,
    finalCount, retries: retries.length, retryAndReadbackMs: retryMs });
  assert.equal(expected.size, confirmedWrites, '每个成功首次报名均对应独立关系');
  assert.equal(distinct, stored.length);
  assert.equal(mismatched, 0);
  assert.equal(stored.length, expected.size);
  assert.equal(finalCount, config.history + expected.size);
  assert.equal(dropped, 0, '未达到请求发出目标');
  assert.ok(unexpected / planned <= 0.01, '非预期错误超过 1%');
  assert.ok((percentile(latency.list, 0.95) ?? 0) <= 1000 && (percentile(latency.detail, 0.95) ?? 0) <= 1000);
  assert.ok(percentile(latency.registration, 0.95) <= (burst ? 3000 : 1500));
}
