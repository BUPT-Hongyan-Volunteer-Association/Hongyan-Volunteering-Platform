import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { randomUUID } from 'node:crypto';
import { browser } from './api-client.mjs';
import { withFlowAccounts } from './flow-accounts-fixture.mjs';

test('活动发布、修订、越权与旧命令在真实 PostgreSQL 上保持一致', t => withFlowAccounts(t, async ({
  app, db, base, student, owner, other, teacher, sample, staffPassword, adminPassword,
}) => {
  await t.test('契约中的每个请求都匹配到对应的方法和路由', () => {
    const file = new URL('../../../packages/contracts/openapi_v1.2.5.yaml', import.meta.url);
    const contract = parse(readFileSync(file, 'utf8'));
    const layers = app.getHttpAdapter().getInstance().router.stack.filter(layer => layer.route);
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
    for (const [path, operations] of Object.entries(contract.paths)) {
      const url = contract.servers[0].url + path;
      const sample = url.replace(/\{[^}]+\}/g, 'route-param');
      const expected = url.replace(/\{[^}]+\}/g, '{}');
      for (const method of methods.filter(key => Object.hasOwn(operations, key))) {
        const first = layers.find(layer => layer.route.methods[method] && layer.match(sample));
        // Express and OpenAPI can use different names for the same positional parameter.
        assert.equal(first?.route.path.replace(/:\w+/g, '{}'), expected, method.toUpperCase() + ' ' + url);
      }
    }
  });

  await t.test('两类审核员待办与领域队列一致，学生和普通负责人不可读', async () => {
    for (const client of [student, owner]) assert.equal((await client.request('/admin/task-overview')).status, 403);
    const dual = browser(base);
    const tech = browser(base);
    await Promise.all([dual.signIn('demo.dual', staffPassword), tech.signIn('demo.admin', adminPassword)]);
    for (const client of [teacher, dual, tech]) {
      const overview = (await client.request('/admin/task-overview')).data;
      const lists = { activity_reviews: 'activity-reviews?status=pending', hour_batches: 'hour-imports?status=pending_review',
        correction_groups: 'hour-correction-groups?status=pending_review', incidents: 'incidents?status=pending', appeals: 'appeals?status=pending' };
      for (const [key, path] of Object.entries(lists)) {
        const page = (await client.request('/admin/'+path+'&page_size=3')).data;
        assert.equal(overview[key], page.total);
        if (key === 'activity_reviews') assert.deepEqual(overview.items,
          page.items.map(review => ({ id: review.id, title: review.snapshot.content.title, revision: review.revision })));
      }
    }
  });
  const created = await owner.write('POST', '/organizer/activities', {
    ...sample.revisions[0].content,
    title: '回归测试',
    location: 'A',
  });
  assert.equal(created.status, 201);
  const id = created.data.id,
    path = '/organizer/activities/' + id;
  const managed = async () => (await owner.request(path)).data;
  const version = async () => (await managed()).activity.version;
  const publicDetail = () => student.request('/activities/' + id);
  const edit = async (fields) =>
    owner.write('PATCH', path, { ...fields, expected_version: await version() });
  const submit = async () => {
    const r = await owner.write('POST', path + '/submit', { expected_version: await version() });
    assert.equal(r.status, 201);
    return r.data;
  };
  const decide = (r, decision, reason, key) =>
    teacher.write(
      'POST',
      '/admin/activity-reviews/' + r.id + '/decision',
      { expected_version: r.version, decision, reason },
      key,
    );

  await t.test('首次驳回与首次发布', async () => {
    const first = await submit();
    const endpoint = '/admin/activity-reviews/' + first.id;
    assert.equal((await teacher.request(endpoint)).data.is_current_pending, true);
    assert.equal((await student.request(endpoint)).status, 403);
    assert.equal((await publicDetail()).status, 404);
    assert.equal((await decide(first, 'rejected', '请修订')).status, 200);
    assert.equal((await managed()).current_review.reason, '请修订');
    assert.equal((await publicDetail()).status, 404);
    assert.equal((await edit({ description: '已修订' })).status, 200);
    assert.equal((await decide(await submit(), 'approved')).status, 200);
    assert.equal((await publicDetail()).data.location, 'A');
  });
  await t.test('删除未发布草稿按负责人、状态和版本核验，确认请求可安全重试', async () => {
    const create = await owner.write('POST', '/organizer/activities', { ...sample.revisions[0].content, title: '删除测试草稿' });
    assert.equal(create.status, 201);
    const url = '/organizer/activities/' + create.data.id;
    const remove = (client, expected_version, key) => client.write('DELETE', url, {expected_version}, key);
    const cancel = (client, expected_version) => client.write('POST', url + '/cancel', { expected_version, reason: '取消测试' });
    for (const client of [owner, teacher]) {
      const rejected = await cancel(client, create.data.version);
      assert.equal(rejected.status, 409);
      assert.equal(rejected.code, 'invalid_state');
    }
    assert.equal(await db.auditEvent.count({ where: { resource_id: create.data.id, action: 'cancel_activity' } }), 0);
    assert.equal(await db.notificationEvent.count({ where: { event_key: 'activity_cancelled:' + create.data.id } }), 0);
    const collaborator = await db.account.findUniqueOrThrow({where:{username:'0000000003'}});
    await db.activityMember.create({data:{activity_id:create.data.id, account_id:collaborator.id, member_role:'collaborator'}});
    assert.equal((await remove(other, create.data.version)).status, 404);
    assert.equal((await remove(student, create.data.version)).status, 404);
    const sent = await owner.write('POST', url + '/submit', {expected_version:create.data.version});
    assert.equal(sent.status, 201);
    const pending = (await owner.request(url)).data;
    assert.equal((await remove(owner, create.data.version)).status, 409);
    assert.equal((await remove(owner, pending.activity.version)).status, 409);
    assert.equal((await decide(sent.data, 'rejected', '请重新核对')).status, 200);
    const draft = (await owner.request(url)).data.activity;
    assert.equal((await cancel(owner, draft.version)).code, 'invalid_state');
    const key = randomUUID();
    const [one,two] = await Promise.all([remove(owner,draft.version,key),remove(owner,draft.version,key)]);
    assert.equal(one.status, 200);
    assert.deepEqual(one.data,two.data);
    assert.equal((await remove(owner,draft.version)).status,404);
    assert.equal((await owner.request(url)).status,404);
    assert.equal((await owner.request(url + '/members')).status,404);
    const pastReview = await teacher.request('/admin/activity-reviews/' + sent.data.id);
    assert.equal(pastReview.data.status, 'rejected');
    assert.equal(pastReview.data.is_current_pending, false);
    assert.equal((await owner.request('/organizer/activities?q=' + encodeURIComponent('删除测试草稿'))).data.total,0);
    assert.equal(await db.auditEvent.count({where:{resource_id:create.data.id,action:'delete_activity_draft'}}),1);
    assert.equal(await db.activityReview.count({where:{id:sent.data.id,status:'rejected'}}),1);
    assert.equal((await owner.write('DELETE',path,{expected_version:await version()})).status,409);
  });
  const participant = await db.student.findUniqueOrThrow({ where: { student_no: '0000000004' } });
  await db.registration.create({
    data: { activity_id: id, student_id: participant.id, status: 'accepted' },
  });
  await t.test('待审、驳回和批准的公开可见性', async () => {
    const approvedActivity = (await managed()).activity;
    const old = approvedActivity.schedule_revision;
    const unchanged = await edit({});
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.data.version, approvedActivity.version);
    assert.equal(unchanged.data.schedule_revision, old);
    assert.equal(unchanged.data.revision_state, 'approved');
    assert.equal((await edit({ location: 'B' })).status, 200);
    let r = await submit();
    assert(
      r.changes.some(
        (c) => c.field_path === 'location' && c.before_value === '"A"' && c.after_value === '"B"',
      ),
    );
    assert.equal((await publicDetail()).data.location, 'A');
    const queue = '/organizer/activities?scope=managed&review_status=pending_review&q=' + approvedActivity.activity_code;
    const [working] = (await owner.request(queue + '&projection=summary')).data.items;
    const [published] = (await owner.request(queue + '&projection=compact&revision_scope=published')).data.items;
    assert.deepEqual([working.id, working.location, working.schedule_revision, working.current_review_id], [id, 'B', r.revision, r.id]);
    assert.deepEqual([published.id, published.schedule_revision, published.current_review_id], [id, old, r.id]);
    assert.ok(!('contacts' in working) && !('group_join_instructions' in working) && !('schedule' in published));
    assert.equal((await other.request(queue + '&projection=summary')).data.total, 0);
    assert.equal((await owner.request(queue + '&projection=unknown')).status, 422);
    assert.equal((await decide(r, 'rejected', '待核实')).status, 200);
    assert.equal((await publicDetail()).data.schedule_revision, old);
    const fallback = await managed();
    assert.equal(fallback.activity.schedule_revision, old);
    assert.equal(fallback.working_snapshot.revision, old);
    assert.equal(fallback.working_snapshot.content.location, 'A');
    assert.equal(fallback.current_review.snapshot.content.location, 'B');
    for (const scope of ['working', 'published']) {
      const list = '/organizer/activities?q=' + encodeURIComponent('回归测试') + '&revision_scope=' + scope;
      assert.equal((await owner.request(list + '&review_status=approved')).data.items[0].location, 'A');
      assert.equal((await owner.request(list + '&review_status=rejected')).data.total, 0);
    }
    const newDraft = await edit({ title: fallback.activity.title });
    assert.equal(newDraft.status, 200);
    assert.equal(newDraft.data.location, 'A');
    assert.equal(newDraft.data.schedule_revision, r.revision + 1);
    assert.equal((await edit({ location: 'B' })).status, 200);
    r = await submit();
    const key = randomUUID();
    const approved = await decide(r, 'approved', undefined, key);
    assert.equal(approved.status, 200);
    assert.deepEqual(await decide(r, 'approved', undefined, key), approved);
    const stale = await decide(r, 'approved');
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'version_conflict');
    const next = (await publicDetail()).data;
    assert.equal(next.location, 'B');
    assert.equal(next.schedule_revision, r.revision);
    assert(!Object.hasOwn(next, 'group_join_instructions'));
    assert.equal(await db.activityChangeEvent.count({ where: { review_id: r.id } }), 1);
    assert.equal(await db.auditEvent.count({ where: { resource_id: r.id, action: 'review_activity' } }), 1);
  });
  await t.test('按页读取审核快照、差异和活动版本', async () => {
    // Ties deliberately span pages. Keep the seed activity in the result set.
    await db.activityReview.updateMany({
      data: { created_at: new Date('2026-01-01T00:00:00Z') },
    });
    const expected = await db.activityReview.findMany({
      orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
    });
    const queue = '/admin/activity-reviews';
    const seen = [];
    for (let page = 1; page <= Math.ceil(expected.length / 2) + 1; page++) {
      const result = await teacher.request(queue + '?page_size=2&page=' + page);
      assert.equal(result.status, 200);
      assert.equal(result.data.total, expected.length);
      assert.deepEqual(
        result.data.items.map((r) => r.id),
        expected.slice((page - 1) * 2, page * 2).map((r) => r.id),
      );
      const summaries = await teacher.request(queue + '/summaries?page_size=2&page=' + page);
      assert.equal(summaries.status, 200);
      assert.equal(summaries.data.total, result.data.total);
      assert.deepEqual(summaries.data.items, result.data.items.map(r => ({
        id: r.id, title: r.snapshot.content.title, revision: r.revision, status: r.status, created_at: r.created_at,
      })));
      for (const review of result.data.items) {
        const { is_current_pending, item_availability, published_registration_revision, ...snapshot } = (await teacher.request(queue + '/' + review.id)).data;
        assert.deepEqual(review, snapshot);
        assert.ok(Array.isArray(item_availability));
        assert.ok(published_registration_revision === null || Number.isInteger(published_registration_revision));
        assert.equal(is_current_pending, review.status === 'pending');
        assert.equal(review.snapshot.activity_id, review.activity_id);
        seen.push(review);
      }
    }
    const approved = seen.find(
      (r) => r.activity_id === id && r.status === 'approved' && r.previous_published_snapshot,
    );
    assert.equal(approved.previous_published_snapshot.content.location, 'A');
    assert.equal(approved.snapshot.content.location, 'B');
    assert.deepEqual(approved.changes, [
      { field_path: 'location', before_value: '"A"', after_value: '"B"' },
    ]);
    const filtered = await teacher.request(queue + '?status=approved&page_size=1&page=2');
    assert.equal(filtered.data.total, expected.filter(r => r.status === 'approved').length);
    assert.equal(filtered.data.items[0].id, seen.filter((r) => r.status === 'approved')[1].id);
    assert.equal((await student.request(queue)).status, 403);
    assert.equal((await teacher.request(queue + '?page_size=101')).status, 422);

    assert.equal((await teacher.request(queue + '/summaries?status=approved&page_size=1&page=2')).data.items[0].id, filtered.data.items[0].id);
    assert.equal((await student.request(queue + '/summaries')).status, 403);
    assert.equal((await teacher.request(queue + '/summaries?page_size=101')).status, 422);

    const history = path + '/revisions';
    const all = (await owner.request(history)).data.items;
    assert.deepEqual(
      all.map((r) => r.revision),
      [4, 3, 2, 1],
    );
    for (const page of [1, 2, 3]) {
      const result = (await owner.request(history + '?page_size=3&page=' + page)).data;
      assert.equal(result.total, 4);
      assert.deepEqual(result.items, all.slice((page - 1) * 3, page * 3));
    }
    assert.deepEqual((await owner.request(history + '/4')).data, approved.snapshot);
    assert.deepEqual(
      (await owner.request(history + '/2')).data,
      approved.previous_published_snapshot,
    );
    assert.equal((await owner.request(history + '?page=0')).status, 422);
    for (const [actor, url, status, code] of [
      [owner, history + '/99', 404, 'not_found'],
      [owner, history + '/9007199254740991', 404, 'not_found'],
      [other, history, 404, 'not_found'],
      [other, history + '/1', 404, 'not_found'],
      [student, history + '/1', 403, 'forbidden'],
    ]) {
      const r = await actor.request(url);
      assert.equal(r.status, status);
      assert.equal(r.code, code);
    }
  });
  await t.test('录取者入群信息、自审拒绝和退出', async () => {
    const member = browser(base),
      dual = browser(base);
    await member.signIn('0000000004', '000004', 't1' + randomUUID());
    const mine = (await member.request('/activities?scope=mine')).data.items.find((a) => a.id === id);
    assert.equal(mine.my_registration_status, 'accepted');
    assert(!Object.hasOwn(mine, 'group_join_instructions'));
    assert.equal(
      (await member.request('/activities/' + id)).data.group_join_instructions,
      '录取后向负责人领取群号',
    );
    assert.equal((await member.request('/auth/logout', { method: 'POST' })).status, 200);
    assert.equal((await member.request('/me')).status, 401);
    await dual.signIn('demo.dual', staffPassword);
    assert.deepEqual((await dual.request('/activities?scope=mine&page=2')).data,
      { items: [], total: 0, page: 2, page_size: 20 });
    const publicView = (await dual.request('/activities/' + id)).data;
    assert.equal(publicView.id, id);
    assert(!Object.hasOwn(publicView, 'group_join_instructions'));
    const item = (await dual.write('POST', '/organizer/activities', sample.revisions[0].content))
      .data;
    const submitted = (
      await dual.write('POST', '/organizer/activities/' + item.id + '/submit', {
        expected_version: item.version,
      })
    ).data;
    const denied = await dual.write(
      'POST',
      '/admin/activity-reviews/' + submitted.id + '/decision',
      { expected_version: submitted.version, decision: 'approved' },
    );
    assert.equal(denied.status, 403);
    assert.equal(denied.code, 'forbidden');
  });
  await t.test('撤回已发布活动的修订后，详情回退且撤回快照保留', async () => {
    const before = await managed();
    await edit({ location: '待撤回地点' });
    const r = await submit();
    assert.equal((await managed()).activity.current_review_id, r.id);
    const response = await owner.write(
      'POST',
      '/organizer/activity-reviews/' + r.id + '/withdraw',
      {
        expected_version: r.version,
        reason: '撤回修订',
      },
    );
    assert.equal(response.status, 200);
    const after = await managed();
    assert.deepEqual(after.working_snapshot, before.published_snapshot);
    assert.equal(after.activity.has_pending_review, false);
    assert.equal(after.current_review.reason, '撤回修订');
    assert.equal((await teacher.request('/admin/activity-reviews/' + r.id)).data.is_current_pending, false);
    assert.equal(
      (await owner.request(path + '/revisions/' + r.revision)).data.revision_state,
      'withdrawn',
    );
  });

  await t.test('创建、送审和批准均校验完整时段的北京时间日期范围', async () => {
    const dates = { duration_start_date: '2027-05-01', duration_end_date: '2027-05-01' };
    const slot = { starts_at: '2027-05-01T15:00:00Z', ends_at: '2027-05-01T16:00:00Z' };
    const rule = { weekday: 6, start_time: '23:00', end_time: '00:00', end_day_offset: 1 };
    const custom = { schedule_type: 'custom', ...dates, slots: [slot] };
    const weekly = { schedule_type: 'weekly', ...dates, weekly_slots: [rule] };
    const input = {
      ...sample.revisions[0].content,
      registration_opens_at: '2027-04-01T08:00:00Z',
      registration_closes_at: '2027-04-20T08:00:00Z',
    };
    const outside = { ...slot, ends_at: '2027-05-01T16:01:00Z' };
    const bad = { ...custom, slots: [outside] };
    function check(response, field) {
      assert.equal(response.status, 422);
      assert.equal(response.details[0].field, field);
    }
    const create = (schedule) =>
      owner.write('POST', '/organizer/activities', { ...input, schedule });
    for (const [schedule, field] of [
      [bad, 'schedule.slots.0'],
      [
        { ...custom, slots: [{ ...slot, starts_at: '2027-04-30T15:59:00Z' }] },
        'schedule.slots.0',
      ],
      [{ ...weekly, weekly_slots: [{ ...rule, end_time: '01:00' }] }, 'schedule.weekly_slots.0'],
      [{ ...weekly, additional_slots: [outside] }, 'schedule.additional_slots.0'],
      [{ ...custom, duration_end_date: '2027-04-30' }, 'schedule.duration_end_date'],
    ])
      check(await create(schedule), field);
    assert.equal((await create(weekly)).status, 201);
    const created = await create(custom);
    assert.equal(created.status, 201);
    const draft = created.data;
    const base = '/organizer/activities/' + draft.id;
    check(
      await owner.write('PATCH', base, { schedule: bad, expected_version: draft.version }),
      'schedule.slots.0',
    );
    const where = { activity_id_revision: { activity_id: draft.id, revision: 1 } };
    // A previously saved snapshot is checked again at each publication boundary.
    const persisted = (schedule) =>
      db.activityRevision.update({ where, data: { content: { ...input, schedule } } });
    const send = () => owner.write('POST', base + '/submit', { expected_version: draft.version });
    await persisted(bad);
    check(await send(), 'schedule.slots.0');
    await persisted(custom);
    const review = await send();
    assert.equal(review.status, 201);
    await persisted(bad);
    check(await decide(review.data, 'approved'), 'schedule.slots.0');
    assert.equal((await owner.request(base)).data.current_review.status, 'pending');
    assert.equal((await student.request('/activities/' + draft.id)).status, 404);
  });
  await t.test('分批活动沿用总日期，修订在锁内保护已有报名项和容量', async () => {
    const date = offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0,10);
    const at = (offset,time) => date(offset) + 'T' + time + '+08:00';
    const firstItem = { id: randomUUID(), role: '图书整理', starts_at: at(-1,'08:30:00'), ends_at: at(-1,'16:00:00'), capacity: 1, waitlist_capacity: 1 };
    const nextItem = { ...firstItem, id: randomUUID(), starts_at: at(1,'08:30:00'), ends_at: at(1,'16:00:00') };
    const config = {
      ...sample.revisions[0].content, title: '服务时段分批', registration_mode: 'batch',
      registration_opens_at: at(-2,'14:00:00'), registration_closes_at: at(1,'12:00:00'),
      schedule: { schedule_type: 'date_range', duration_start_date: date(-1), duration_end_date: date(1) },
      registration_items: [firstItem,nextItem], allow_multiple_slots: true,
    };
    const tooLarge = await owner.write('POST','/organizer/activities',{ title:'整批', capacity:10001 });
    assert.equal(tooLarge.status,422);
    const largeBatch = await owner.write('POST','/organizer/activities',{
      ...config,registration_items:[{...firstItem,capacity:6000},{...nextItem,capacity:6000}],
    });
    assert.equal(largeBatch.status,201);
    assert.equal(largeBatch.data.capacity,12000);
    const made = await owner.write('POST', '/organizer/activities', config);
    assert.equal(made.status, 201);
    assert.equal(made.data.capacity, 2);
    const path = '/organizer/activities/' + made.data.id;
    const send = async () => owner.write('POST', path + '/submit', { expected_version: (await owner.request(path)).data.activity.version });
    const edit = async fields => owner.write('PATCH', path, { ...fields, expected_version: (await owner.request(path)).data.activity.version });
    const approve = async () => decide((await send()).data,'approved');
    assert.equal((await approve()).status, 200);
    const publicPath = '/activities/' + made.data.id;
    const publicView = (await student.request(publicPath)).data;
    assert.equal(publicView.is_ongoing, true);
    assert.equal(publicView.registration_phase,'open');
    assert.equal(publicView.item_availability[0].remaining,2);
    const application = await student.write('POST',publicPath + '/registrations',{published_revision:publicView.published_revision,item_ids:[nextItem.id]});
    assert.equal(application.status,201);
    await edit({ registration_items: [firstItem,{...nextItem,role:'校内引导'}] });
    assert.equal((await send()).status,409);
    await edit({ registration_items:[firstItem,{...nextItem,waitlist_capacity:0}] });
    const changed = (await send()).data;
    assert.equal((await other.write('POST',publicPath + '/registrations',{published_revision:publicView.published_revision,item_ids:[nextItem.id]})).status,201);
    const {item_availability: summary, published_registration_revision} = (await teacher.request('/admin/activity-reviews/' + changed.id)).data;
    assert.equal(published_registration_revision, publicView.published_revision);
    assert.notEqual(published_registration_revision, changed.revision);
    assert.equal(summary.find(row=>row.item_id===nextItem.id).submitted_count,2);
    assert.equal((await decide(changed,'approved')).code,'capacity_conflict');
    assert.equal((await student.request(publicPath)).data.item_availability[1].waitlist_capacity,1);
    const registration = application.data.items[0];
    const accepted = await owner.write('POST','/organizer/registrations/' + registration.id + '/decision',{
      expected_version:registration.version,decision:'accepted',
    });
    assert.equal(accepted.status,200);
    const window = '&from=' + encodeURIComponent(at(-1,'00:00:00')) + '&to=' + encodeURIComponent(at(3,'00:00:00'));
    const personal = (await student.request('/timeline?scope=mine' + window)).data.items.find(r=>r.activity_id===made.data.id);
    assert.equal(personal.duration_start_date,date(-1));
    assert.equal(personal.duration_end_date,date(1));
    assert.equal(personal.my_item_labels.length,1);
    assert.ok(personal.my_item_labels[0].includes(date(1)));
    const publicItems = (await other.request('/timeline?scope=public' + window)).data.items;
    assert.ok(publicItems.every(item => !('my_item_labels' in item)));

  });
  await t.test('活动列表跨批筛选后仍返回准确总数和稳定页序', async () => {
    const original = sample.revisions[0],
      count = 104;
    const activities = Array.from({ length: count }, (_, index) => ({
      id: randomUUID(),
      activity_code: 'LIST-' + String(index).padStart(3, '0'),
      status: 'published',
      working_revision: 1,
      published_revision: 1,
    }));
    await db.activity.createMany({ data: activities });
    await db.activityMember.createMany({
      data: activities.map((a) => ({
        activity_id: a.id,
        account_id: original.created_by,
        member_role: 'owner',
      })),
    });
    await db.activityRevision.createMany({
      data: activities.map((a, i) => ({
        activity_id: a.id,
        revision: 1,
        revision_state: 'approved',
        created_by: original.created_by,
        content: { ...original.content, campus: i % 2 ? '东区' : '西区' },
      })),
    });
    for (const [actor, endpoint] of [
      [student, '/activities'],
      [owner, '/organizer/activities'],
    ]) {
      const search =
        '?q=LIST-&campus=' +
        encodeURIComponent('东区') +
        '&registration_phase=open&page_size=2&page=';
      const last = (await actor.request(endpoint + search + '26')).data;
      assert.equal(last.total, 52);
      assert.deepEqual(
        last.items.map((a) => a.activity_code),
        ['LIST-101', 'LIST-103'],
      );
      assert.deepEqual((await actor.request(endpoint + search + '27')).data.items, []);
    }
  });

  await t.test('跨活动操作与两个旧窗口', async () => {
    const original = await version();
    assert.equal((await other.request(path)).status, 404);
    assert.equal((await other.request(path + '/members')).status, 404);
    assert.equal(
      (await other.write('PATCH', path, { expected_version: original, title: '越权' })).status,
      404,
    );
    assert.equal(
      (await other.write('POST', path + '/submit', { expected_version: original })).status,
      404,
    );
    assert.equal(await version(), original);
    const saves = await Promise.all(
      ['窗口一', '窗口二'].map((title) =>
        owner.write('PATCH', path, { expected_version: original, title }),
      ),
    );
    assert.deepEqual(saves.map((s) => s.status).sort(), [200, 409]);
    assert.equal(saves.find((s) => s.status === 409).code, 'version_conflict');
  });

  await t.test('两名学生竞争最后一席时只写入一次录取和决定事件', async () => {
    // One participant is already accepted.
    assert.equal((await edit({ capacity: 2, waitlist_capacity: 1 })).status, 200);
    assert.equal((await decide(await submit(), 'approved')).status, 200);
    const applications = await Promise.all([student, other].map((actor) =>
      actor.write('POST', '/activities/' + id + '/registrations', {}),
    ));
    const commands = applications.map((r) => {
      assert.equal(r.status, 201);
      const key = randomUUID();
      return () => owner.write('POST', '/organizer/registrations/' + r.data.items[0].id + '/decision?scope=managed',
        { expected_version: r.data.items[0].version, decision: 'accepted' }, key);
    });
    const decisions = await Promise.all(commands.map((run) => run()));
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
    assert.equal(decisions.find((r) => r.status === 409).code, 'capacity_conflict');
    const winner = decisions.findIndex((r) => r.status === 200);
    assert.deepEqual(await commands[winner](), decisions[winner]);
    assert.equal(await db.registration.count({ where: { activity_id: id, status: 'accepted' } }), 2);
    assert.equal(await db.notificationEvent.count({ where: { activity_id: id, event_type: 'registration_decided' } }), 1);
  });

  await t.test('按日活动从标题草稿到录取：报名分钟边界、校区筛选和版本图片权限', async (t) => {
    const create = await owner.write('POST', '/organizer/activities', {
      title: '双校区书籍整理',
    });
    assert.equal(create.status, 201);
    const base = '/organizer/activities/' + create.data.id,
      publicPath = '/activities/' + create.data.id;
    assert.equal(create.data.starts_at, undefined);
    const version = async () => (await owner.request(base)).data.activity.version;
    const save = async (fields) =>
      owner.write('PATCH', base, { ...fields, expected_version: await version() });
    const send = async () =>
      owner.write('POST', base + '/submit', { expected_version: await version() });
    const missing = await send();
    assert.equal(missing.status, 422);
    for (const key of [
      'description',
      'transport_notes',
      'duration_start_date',
      'duration_end_date',
      'contacts',
      'group_join_instructions',
      'hours_import_date',
    ])
      assert.ok(
        missing.details.some((d) => d.field === key),
        key,
      );
    for (const [field, value] of Object.entries({
      eligibility_text: '旧条件', selection_text: '旧说明', expected_hours: '1.0', expected_hours_basis: 'whole_activity',
      phone: '13800000000', wechat: 'reader01', contact_text: '服务台',
      result_expected_date: '2026-11-25', result_expected_at: '2026-11-25T01:00:00Z', hours_import_expected_at: '2026-11-25T01:00:00Z',
    })) {
      const retired = await save({ [field]: value });
      assert.equal(retired.status, 422, field);
      assert.ok(retired.details.some(issue => issue.field === field));
    }
    const invalidContacts = await save({ contacts: ['13800000000','  '] });
    assert.equal(invalidContacts.status, 422);
    assert.ok(invalidContacts.details.some(d => d.field === 'contacts.1'));
    assert.equal((await save({contacts:[]})).status,200);
    assert.ok((await send()).details.some(d => d.field === 'contacts'));
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kSAAAAAASUVORK5CYII=';
    assert.equal((await save({ group_qr_upload: 'data:image/png;base64,eA==' })).status, 422);
    const tooLarge =
      'data:image/jpeg;base64,' + Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64');
    assert.equal((await save({ group_qr_upload: tooLarge })).status, 422);
    const at = (time) => '2025-05-01T' + time + '+08:00';
    const saved = await save({
      campus: '两个校区',
      location: '图书馆',
      description: '整理书籍',
      beneficiaries: '师生',
      meeting_point: '服务台',
      transport_notes: '步行到馆',
      capacity: 10,
      contacts: ['13800000000', '志协办公室 A205', '13900000000'],
      schedule: {
        schedule_type: 'date_range',
        duration_start_date: '2025-05-01',
        duration_end_date: '2025-05-01',
      },
      registration_opens_at: '2025-04-30T23:59:00+08:00',
      registration_closes_at: at('09:30:00'),
      group_qr_upload: png,
      hours_rule_text: '以实到记录为准',
      hours_import_date: '2025-05-05',
    });
    assert.equal(saved.status, 200);
    for (const patch of [
      { registration_opens_at: at('00:00:00') },
      { registration_closes_at: '2025-05-02T00:00:00+08:00' },
    ]) {
      const invalidTime = await save(patch);
      assert.equal(invalidTime.status, 422);
      assert.equal(invalidTime.details[0].field, Object.keys(patch)[0]);
    }

    const image = '/activity-group-images/' + saved.data.group_qr_id;
    const review = await send();
    assert.equal(review.status, 201);
    assert.equal((await teacher.raw(image)).headers.get('content-type'), 'image/png');
    assert.equal((await other.raw(image)).status, 404);
    assert.equal((await decide(review.data, 'approved')).status, 200);
    for (const campus of ['沙河', '西土城校区', '海淀校区']) {
      const items = (
        await student.request(
          '/activities?q=' +
            encodeURIComponent('双校区书籍整理') +
            '&campus=' +
            encodeURIComponent(campus),
        )
      ).data.items;
      assert.equal(items.length, 1);
      assert.equal(items[0].group_qr_id, undefined);
      assert.deepEqual(items[0].contacts, ['13800000000', '志协办公室 A205', '13900000000']);
      assert.equal(items[0].result_expected_date, undefined);
      assert.equal(items[0].result_expected_at, undefined);
    }
    assert.equal((await student.request(publicPath)).data.group_qr_id, undefined);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at('09:29:59')) });
    const apply = (actor) => actor.write('POST', publicPath + '/registrations', {});
    const a = await apply(student),
      b = await apply(other);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    t.mock.timers.setTime(Date.parse(at('09:30:00')));
    assert.equal((await apply(student)).code, 'registration_closed');
    const admit = (application) =>
      owner.write('POST', '/organizer/registrations/' + application.data.items[0].id + '/decision', {
        expected_version: application.data.items[0].version,
        decision: 'accepted',
      });
    t.mock.timers.setTime(Date.parse(at('23:59:59')));
    assert.equal((await admit(a)).status, 200);
    assert.equal((await student.raw(image)).status, 200);
    t.mock.timers.tick(1000);
    assert.equal((await admit(b)).status, 409);
    const replacement = await save({
      group_qr_upload: png,
      group_join_instructions: '书籍整理群',
      precautions: '自带手套',
      safety_notes: '活动前培训',
    });
    const nextImage = '/activity-group-images/' + replacement.data.group_qr_id;
    assert.notEqual(nextImage, image);
    const next = await send();
    assert.equal((await student.raw(nextImage)).status, 404);
    assert.equal((await student.raw(image)).status, 200);
    assert.equal((await decide(next.data, 'approved')).status, 200);
    assert.equal((await student.raw(nextImage)).status, 200);
    assert.equal((await student.raw(image)).status, 404);
    assert.equal((await teacher.raw(image)).status, 200);
    const cleared = await save({ group_qr_id: null, precautions: null, safety_notes: null });
    assert.equal(cleared.status, 200);
    for (const key of ['group_qr_id', 'precautions', 'safety_notes'])
      assert.equal(cleared.data[key], undefined);
    const reviewAtEnd = await send();
    assert.equal(reviewAtEnd.status, 201);
    const finish = (actor, expected_version, key) => actor.write('POST', base + '/complete', { expected_version }, key);
    const finalVersion = await version();
    t.mock.timers.setTime(Date.parse(at('23:59:59')));
    assert.equal((await finish(owner, finalVersion)).status, 409);
    t.mock.timers.tick(1000);
    const finishKey = randomUUID();
    const completed = await finish(teacher, finalVersion, finishKey);
    assert.equal(completed.data?.status, 'completed', JSON.stringify(completed));
    assert.deepEqual(await finish(teacher, finalVersion, finishKey), completed);
    const reread = (await owner.request(base)).data.activity;
    assert.equal(completed.data.revision_state, 'approved');
    assert.deepEqual({ ...completed.data, state_evaluated_at: reread.state_evaluated_at }, reread);
    assert.equal((await decide(reviewAtEnd.data, 'approved')).status, 409);
    assert.equal((await student.request(publicPath)).data.status, 'completed');
    const myRow = (await other.request('/me/registrations?id=' + b.data.items[0].id)).data.items[0];
    assert.deepEqual([myRow.status, myRow.activity_status], ['submitted', 'completed']);
    const event = await db.notificationEvent.findUniqueOrThrow({ where: { event_key: 'activity_completed:' + create.data.id } });
    assert.equal(event.payload.actor_id, (await teacher.request('/me')).data.account_id);
    assert.deepEqual(event.payload.recipient_student_ids, [b.data.items[0].student_id]);
    assert.equal(event.resource_id, create.data.id);
    assert.equal(event.payload.activity_title, '双校区书籍整理');
  });

  await t.test('首次待审由协作者取消，旧审批失效，未公开内容对学生不可见', async () => {
    const created = await owner.write('POST', '/organizer/activities', { ...sample.revisions[0].content, title: '未发布活动收尾' });
    const url = '/organizer/activities/' + created.data.id;
    const first = await owner.write('POST', url + '/submit', { expected_version: created.data.version });
    const draft = (await owner.request(url)).data.activity;
    const cancel = (actor, expected_version, reason = '场地关闭', key) => actor.write('POST', url + '/cancel', { expected_version, reason }, key);
    assert.equal((await cancel(student, draft.version)).status, 403);
    assert.equal((await cancel(other, draft.version)).status, 404);
    const collaborator = await db.account.findUniqueOrThrow({ where: { username: '0000000003' } });
    await db.activityMember.create({ data: { activity_id: draft.id, account_id: collaborator.id, member_role: 'collaborator' } });
    assert.equal((await cancel(other, draft.version - 1)).code, 'version_conflict');
    assert.equal((await cancel(other, draft.version, '  ')).status, 422);
    const key = randomUUID();
    const command = () => cancel(other, draft.version, '场地关闭', key);
    const [one, two] = await Promise.all([command(), command()]);
    assert.equal(one.status, 200);
    assert.deepEqual(two, one);
    assert.equal(one.data.status, 'cancelled');
    assert.equal((await decide(first.data, 'approved')).status, 409);
    const reread = (await teacher.request(url)).data;
    assert.equal(reread.cancellation_reason, '场地关闭');
    assert.equal(one.data.revision_state, 'cancelled');
    assert.deepEqual({ ...one.data, state_evaluated_at: reread.activity.state_evaluated_at }, reread.activity);
    assert.equal((await student.request('/activities/' + draft.id)).status, 404);
    assert.equal((await student.request('/activities?status=cancelled&q=' + encodeURIComponent(draft.title))).data.total, 0);
    assert.equal(await db.auditEvent.count({ where: { resource_id: draft.id, action: 'cancel_activity' } }), 1);
    assert.equal(await db.notificationEvent.count({ where: { event_key: 'activity_cancelled:' + draft.id } }), 1);
    await db.activityMember.delete({ where: { activity_id_account_id: { activity_id: draft.id, account_id: collaborator.id } } });
    assert.equal((await command()).status, 404);
  });

  await t.test('取消已发布活动与修订审批争用同一版本，保留最后获批快照', async () => {
    const created = await owner.write('POST', '/organizer/activities', { ...sample.revisions[0].content, title: '修订竞争前' });
    assert.equal(created.status, 201);
    const activityId = created.data.id;
    const url = '/organizer/activities/' + activityId;
    const send = expected_version => owner.write('POST', url + '/submit', { expected_version });
    const first = await send(created.data.version);
    assert.equal((await decide(first.data, 'approved')).status, 200);
    const published = (await owner.request(url)).data.activity;
    const changed = await owner.write('PATCH', url, { expected_version: published.version, title: '修订竞争后' });
    const review = await send(changed.data.version);
    const pending = (await owner.request(url)).data.activity;
    const cancel = expected_version => owner.write('POST', url + '/cancel', { expected_version, reason: '服务场地关闭' });
    const [closed, approved] = await Promise.all([cancel(pending.version), decide(review.data, 'approved')]);
    assert.deepEqual([closed.status, approved.status].sort(), [200, 409]);
    const revisionWon = approved.status === 200;
    if (revisionWon) {
      assert.equal(closed.code, 'version_conflict');
      const fresh = (await owner.request(url)).data.activity;
      assert.equal(fresh.status, 'published');
      assert.equal((await cancel(fresh.version)).status, 200);
    }
    const final = (await student.request('/activities/' + activityId)).data;
    assert.equal(final.status, 'cancelled');
    assert.equal(final.title, revisionWon ? '修订竞争后' : '修订竞争前');
    const managedDetail = (await teacher.request(url)).data;
    assert.equal(managedDetail.current_review.status, revisionWon ? 'approved' : 'cancelled');
    assert.equal(managedDetail.current_review.snapshot.revision_state, managedDetail.current_review.status);
    assert.equal(managedDetail.activity.has_pending_review, false);
    assert.equal(managedDetail.activity.published_revision, final.schedule_revision);
    assert.equal(await db.auditEvent.count({ where: { resource_id: review.data.id, action: 'review_activity' } }),
      revisionWon ? 1 : 0);
    assert.equal(await db.auditEvent.count({ where: { resource_id: activityId, action: 'cancel_activity' } }), 1);
    const event = await db.notificationEvent.findUniqueOrThrow({ where: { event_key: 'activity_cancelled:' + activityId } });
    assert.equal(event.source_revision, final.schedule_revision);
    assert.equal(event.payload.activity_title, final.title);
  });
}));
