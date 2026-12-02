import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../dist/app.js';
import { Database } from '../dist/database.js';
import { browser } from './api-client.mjs';
import { prepareTestDatabase } from './prepare-test-database.mjs';

test('现场异常批量登记、撤销、版本与活动权限', async (t) => {
  const password = 'T1' + randomUUID();
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: password });
  const app = await createApp();
  try {
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1';
    const [student, owner, outsider, helper, teacher] = Array.from({ length: 5 }, () => browser(base));
    await Promise.all([
      student.signIn('0000000001', '000001', password),
      owner.signIn('0000000002', '000002', password),
      outsider.signIn('0000000003', '000003', password),
      helper.signIn('0000000004', '000004', password),
      teacher.signIn('demo.teacher', password),
    ]);
    const db = app.get(Database);
    const approved = await db.activityRevision.findFirstOrThrow({ where: { activity: { activity_code: 'P2026-0001' } } });
    const activity_id = approved.activity_id;
    const day = '2026-11-09';
    const schedule = {schedule_type: 'date_range', duration_start_date: day, duration_end_date: day};
    await db.activityRevision.update({where: {activity_id_revision: {activity_id, revision: approved.revision}},
      data: {content: {...approved.content, schedule}}});
    const getStudent = (student_no) => db.student.findUniqueOrThrow({ where: { student_no } });
    const [p1, spare] = await Promise.all(['0000000001', '0000000002'].map(getStudent));
    await db.registration.createMany({ data: [p1, spare].map(({ id: student_id }) => ({
      activity_id, student_id, status: 'accepted',
    })) });
    const path = `/organizer/activities/${activity_id}/incidents`;
    const fields = { service_date: day, kind: 'late', facts: '内部现场记录' };
    const batch = { ...fields, people: [p1, spare].map(p => ({student_id:p.id})) };
    const key = randomUUID();
    assert.equal((await owner.write('POST', path, {...batch, service_date: undefined})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, service_date: '2026-11-08'})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, kind: 'excused'})).status, 422);
    assert.equal((await owner.write('POST', path, {...batch, occurred_at: '2026-11-10T00:00:00+08:00'})).status, 422);
    assert.equal((await outsider.write('POST', path, batch)).status, 404);
    assert.equal((await student.write('POST', path, batch)).status, 403);
    const [first,replay] = await Promise.all([owner.write('POST', path, batch, key), owner.write('POST', path, batch, key)]);
    assert.equal(first.status, 201, JSON.stringify(first));
    assert.deepEqual(first, replay);
    assert.equal((await owner.request(path + '?service_date=' + day)).data.total, 2);
    assert.equal((await owner.request(path + '?service_date=2026-11-08')).data.total, 0);
    const [one, two] = first.data;
    await db.roleGrant.create({data:{account_id:spare.account_id, role:'reviewer'}});
    assert.equal((await owner.write('POST', '/admin/incidents/' + one.id + '/decision', {
      decision:'confirmed', reason:'自审', expected_version:one.version,
    })).status, 403);
    const own = () => student.request('/me/incidents?view=activity&activity_id=' + activity_id);
    assert.equal((await own()).data.total, 1);
    const [summary] = (await own()).data.items;
    assert.equal(summary.activity_title, approved.content.title);
    assert.equal(summary.activity_code, 'P2026-0001');
    assert.equal(summary.service_date, day);
    assert.equal((await own()).data.items[0].facts, '');
    assert.equal((await student.request('/me/incidents')).data.total, 0);
    assert.equal((await outsider.request('/me/incidents?view=activity')).data.total, 0);
    assert.equal((await helper.request(path)).data.items[0].can_edit, false);
    assert.equal((await teacher.request('/admin/incidents?status=pending&activity_id=' + activity_id)).data.total, 2);
    assert.equal((await owner.write('POST', path, {...batch, people: [batch.people[0], {student_id: randomUUID()}]})).status, 404);
    assert.equal((await owner.request(path)).data.total, 2);
    const duplicateDay = await owner.write('POST', path, batch);
    assert.equal(duplicateDay.status, 201);
    const target = path + '/' + one.id;
    const edit = { ...fields, facts: '补充核对经过', expected_version: one.version };
    assert.equal((await helper.write('PUT', target, edit)).status, 404);
    const revised = await owner.write('PUT', target, edit);
    assert.equal(revised.data.facts, edit.facts);
    const approve = (row, decision) => teacher.write('POST', '/admin/incidents/' + row.id + '/decision', {
      decision, reason: '已核对', expected_version: row.version,
    });
    assert.equal((await approve(one, 'confirmed')).status, 409);
    assert.equal((await approve(revised.data, 'confirmed')).status, 200);
    assert.equal((await student.request('/me/incidents')).data.items[0].id, one.id);
    assert.equal((await approve(two, 'rejected')).data.status, 'rejected');
    const [next, racing] = duplicateDay.data;
    assert.equal((await owner.write('DELETE', path + '/' + next.id, {expected_version: next.version})).data.status, 'withdrawn');
    assert.ok((await own()).data.items.some(row => row.id === next.id && row.status === 'withdrawn'));
    const race = await Promise.all([approve(racing, 'rejected'), owner.write('PUT', path + '/' + racing.id, {...edit, expected_version: racing.version})]);
    assert.deepEqual(race.map(r => r.status).sort(), [200,409]);
    const stranger = { student_no: '0000000003', student_name: '同学乙' };
    const unregistered = { ...fields, kind: 'unregistered_participation', people: [stranger] };
    assert.equal((await owner.write('POST', path, {...unregistered, people: [{...stranger, student_name:'错名'}]})).status, 422);
    assert.equal((await owner.write('POST', path, unregistered)).status, 201);
    assert.equal((await outsider.request('/me/incidents?view=activity')).data.total, 1);
  } finally {
    await app.close();
  }
});
