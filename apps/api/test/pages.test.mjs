import test from 'node:test';
import { PNG } from 'pngjs';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { createScheduleDataset, seedActivities } from './timeline-fixture.mjs';

import { seedStudents } from './prepare-test-database.mjs';
import { withPages, lostTeamMessage, link, button, visible, chooseDate, pickOption, focusPage, holdResponse, loseWriteResponse, requestsMatching, settleRender, capture, fits } from './page-environment.mjs';

test('三端页面、真实发布与报名录取流程', { timeout: 10 * 60_000 }, async t => {
  await withPages(t, async ({ password, web, admin, api, student, owner, joined, helper, teacher, db, first, firstDate }) => {
    // The cross-page roster below contains 48 active applications before further students apply.
    await db.$executeRaw`UPDATE activity_revision SET content = jsonb_set(content, '{waitlist_capacity}', '30')
      WHERE activity_id = ${first.id}::uuid AND revision = ${first.published_revision}`;
    for (const page of [student, owner]) await page.setViewportSize({ width: 1440, height: 900 });

    await t.test('慢响应下保留报名名单和活动摘要，过期查询不覆盖最新筛选', async t => {
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await visible(owner.locator('.status-filters'));
      await student.goto(web);
      const title = demoActivities.open.title;
      await visible(link(student, title));
      const query = student.getByRole('searchbox', { name: '查找活动' });
      const publicList = url => url.pathname === '/api/v1/activities';
      await query.fill('等待响应的筛选');
      const slow = await holdResponse(student, url => publicList(url) && url.searchParams.get('q') === '等待响应的筛选');
      await button(student, '搜索').click();
      try {
        await slow.received;
        await visible(student.locator('.activity-list[inert]'));
        await query.fill(title);
        await button(student, '搜索').click();
        await visible(link(student, title));
      } finally { await slow.release(); }
      await settleRender(student);
      await visible(link(student, title));
      await query.fill('尚未提交的搜索词');
      const refresh = student.waitForRequest(req => publicList(new URL(req.url())));
      await focusPage(student);
      assert.equal(new URL((await refresh).url()).searchParams.get('q'), title);
      assert.equal(await query.inputValue(), '尚未提交的搜索词');

      const detailPath = '/api/v1/activities/' + first.id;
      const details = await holdResponse(student, url => url.pathname === detailPath);
      const detailReads = requestsMatching(t, student, req => new URL(req.url()).pathname === detailPath);
      await link(student, title).click();
      try {
        await details.received;
        await visible(student.getByRole('heading', { name: title }));
        await visible(student.getByText('正在读取报名信息…'));
        assert.equal(await student.locator('form.signup').count(), 0);
        const focusChecked = student.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/me');
        await focusPage(student);
        await focusChecked;
        assert.equal(detailReads.length, 1, '导航在途时聚焦复用同页读取');
        const rechecked = student.waitForResponse(r => new URL(r.url()).pathname === detailPath);
        await student.evaluate(() => {
          window.dispatchEvent(new Event('blur'));
          window.dispatchEvent(new Event('focus'));
        });
        await rechecked;
        assert.equal(detailReads.length, 2, '离开页面再返回时重新核对身份与名额');
      } finally { await details.release(); }
      await student.getByText('正在读取报名信息…').waitFor({ state: 'detached' });
      const back = await holdResponse(student, publicList);
      await link(student, '返回活动列表').click();
      try {
        await back.received;
        await visible(link(student, title));
        assert.equal(await student.locator('.activity-list li').count(), 1);
      } finally { await back.release(); }

      const roster = owner.getByRole('searchbox', { name: '姓名或学号' });
      assert.ok(await button(owner, '导出名单').isDisabled());
      assert.equal(await owner.getByLabel('选择本页').count(), 0);
      await button(owner, '查看全部状态（1）').click();
      await visible(owner.getByLabel('选择本页'));
      const pending = await holdResponse(owner, url => url.pathname.endsWith('/registrations') && url.searchParams.get('q') === '暂缓的名单查询');
      await roster.fill('暂缓的名单查询');
      try {
        await pending.received;
        await visible(owner.locator('.status-filters'));
        await visible(owner.locator('.data-grid[inert]'));
        assert.ok(await button(owner, '导出名单').isDisabled());
        await roster.fill('');
        await visible(owner.locator('.data-grid:not([inert])'));
      } finally { await pending.release(); }
      await settleRender(owner);
      assert.ok(await button(owner, '导出名单').isEnabled());
      assert.equal(await roster.inputValue(), '');
    });

    function restoreViewports(t) {
      for (const page of [student, owner, teacher]) {
        const original = page.viewportSize();
        t.after(() => page.setViewportSize(original));
      }
    }

    await t.test('宽屏正文铺满侧栏以外的空间，收起侧栏后随之扩展', async t => {
      restoreViewports(t);
      for (const page of [student, owner, teacher]) {
        await page.setViewportSize({ width: 1920, height: 1080 });
      }
      await link(student, '活动发现').click();
      await link(student, demoActivities.open.title).click();
      await link(owner, '我的管理活动').click();
      for (const page of [student, owner, teacher]) {
        const rail = await page.locator('.app-rail').boundingBox();
        const main = await page.getByRole('main').boundingBox();
        assert.equal(main.x, rail.x + rail.width);
        const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth);
        assert.equal(main.x + main.width, viewportWidth);
        await fits(page);
      }
      const detail = student.locator('.activity-detail');
      await visible(detail);
      const detailWidths = await detail.evaluate((article) => {
        const main = article.closest('main');
        const style = getComputedStyle(main);
        return {
          actual: article.getBoundingClientRect().width,
          available: main.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        };
      });
      assert.equal(detailWidths.actual, detailWidths.available);
      await button(teacher, '收起导航').click();
      const main = await teacher.getByRole('main').boundingBox();
      assert.equal(main.x, 0);
      assert.equal(main.width, await teacher.evaluate(() => document.documentElement.clientWidth));
      await button(teacher, '展开导航').click();
    });

    await t.test('两种宽度从首页抵达个人页、活动工作区、后台和日程', async t => {
      restoreViewports(t);
      for (const width of [390, 1440]) {
        for (const p of [student, owner, teacher]) await p.setViewportSize({ width, height: 900 });
        await student.goto(web);
        for (const name of ['我的参与', '通知', '我的']) {
          await link(student, name).click();
          await visible(student.getByRole('heading', { name, exact: true }));
          if (name === '我的参与') await visible(student.getByText('暂无参与记录'));
          await fits(student);
        }
        await link(student, '我的时长').click();
        await visible(student.getByText('0.0 小时', { exact: true }));
        await fits(student);
        await link(student, '返回我的').click();
        await link(student, '本人记录与反馈').click();
        await visible(link(student, '提交漏记反馈'));
        await fits(student);
        await link(student, '返回我的').click();
        await link(student, '我的日程').click();
        await visible(student.getByText('该窗口和筛选条件下没有活动'));
        await link(student, '活动发现').click();
        await link(student, '活动日程').click();
        await visible(student.locator(width === 390 ? '.schedule-list' : '.chart-scroll'));
        await fits(student);
        assert.equal(await student.getByRole('navigation', { name: '活动管理' }).count(), 0);
        assert.equal(await link(student, '管理').count(), 0);
        await owner.goto(web);
        const studentMenu = owner.getByRole('navigation', { name: '学生导航' });
        const management = owner.getByRole('navigation', { name: '活动管理' });
        if (width === 390) {
          await studentMenu.getByRole('link', { name: '管理', exact: true }).click();
          const mobileManagement = owner.getByRole('navigation', { name: '管理页面' });
          await visible(mobileManagement);
          assert.deepEqual(await mobileManagement.getByRole('link').allTextContents(), ['我的管理活动', '新建活动', '管理日程']);
          await link(mobileManagement, '新建活动').click();
          await owner.waitForURL('**/managed/new');
          await link(mobileManagement, '我的管理活动').click();
        } else {
          await visible(management);
          const top = await studentMenu.boundingBox(),
            bottom = await management.boundingBox();
          assert.ok(top.y + top.height <= bottom.y);
          assert.equal(
            await management.evaluate((el) => getComputedStyle(el).borderTopWidth),
            '1px',
          );
          for (const [name, path] of [
            ['新建活动', '/managed/new'],
            ['管理日程', '/managed-schedule'],
            ['我的管理活动', '/managed'],
          ]) {
            const entry = management.getByRole('link', { name, exact: true });
            await entry.click();
            await owner.waitForURL((u) => u.pathname === path);
            assert.equal(await entry.getAttribute('aria-current'), 'page');
            assert.equal(await management.locator('a.current').count(), 1);
            assert.equal(await studentMenu.getByRole('link').count(), 5);
          }
        }
        await link(owner, demoActivities.open.title).click();
        const workspace = owner.getByRole('navigation', { name: '活动工作区' });
        await visible(link(workspace, '团队与交接'));
        assert.deepEqual(await workspace.getByRole('link').allTextContents(),
          ['活动设置', '报名管理', '通知与现场', '时长管理', '团队与交接', '编辑与送审']);
        for (const [groupName, tab] of [
          ['报名管理', '退出与恢复'],
          ['通知与现场', '通知与回执'],
          ['通知与现场', '异常登记'],
          ['时长管理', '时长批次'],
          ['时长管理', '时长台账'],
          ['时长管理', '时长反馈'],
          ['时长管理', '错账修复'],
        ]) {
          const heading = link(workspace, groupName);
          if (await heading.getAttribute('aria-current') !== 'location') await heading.click();
          const group = workspace.getByRole('group', { name: groupName, exact: true });
          await visible(group);
          assert.equal(await workspace.getByRole('group').count(), 1);
          assert.equal(await group.getByRole('link').count(), groupName === '时长管理' ? 4 : 2);
          assert.equal(await button(owner, '取消活动').count(), 0);
          await link(group, tab).click();
          await visible(workspace.locator('a.current').filter({ hasText: tab }));
          assert.equal(await workspace.locator('a[aria-current="page"]').count(), 1);
          if (tab === '通知与回执') {
            const box = await heading.boundingBox(), entry = await link(group, tab).boundingBox();
            assert.ok(box && entry && entry.y >= box.y + box.height);
            await visible(owner.getByText(/本活动还没有发出过通知/));
            await fits(owner);
            continue;
          }
          if (tab === '时长批次') {
            await visible(owner.getByText('本活动还没有上传批次'));
            assert.ok(await button(owner, '上传并预览').isDisabled());
            await fits(owner);
            continue;
          }
          if (tab === '异常登记') {
            await visible(owner.getByText('没有异常记录'));
            await visible(button(owner, '登记异常'));
            await fits(owner);
            continue;
          }
          const empty = {
            退出与恢复: '暂无符合条件的退出申请',
            时长反馈: '当前没有反馈',
            错账修复: '当前没有修复申请',
            时长台账: '当前条件下没有时长记录',
          }[tab];
          await visible(owner.getByText(empty, { exact: true }));
          await fits(owner);
        }
        const inbox = teacher.getByRole('navigation', { name: '审核待办' });
        const reads = [];
        const collect = request => {
          const path = new URL(request.url()).pathname;
          if (/\/(summaries|hour-import-summaries|hour-correction-groups|appeals|incidents)$/.test(path)) reads.push(path);
        };
        teacher.on('request', collect);
        if (width === 390) await teacher.route('**/admin/task-overview', route => route.abort(), { times: 1 });
        await teacher.goto(admin);
        await visible(teacher.locator('.record-list-pane .entry-list a'));
        if (width === 390) {
          await visible(button(teacher, '重读待办数量'));
          assert.equal(await inbox.getByText('暂时无法读取').count(), 5);
          await button(teacher, '重读待办数量').click();
        }
        await visible(link(inbox, '活动审核 待审 1 项'));
        assert.equal(await inbox.getByRole('link').count(), 5);
        teacher.off('request', collect);
        assert.deepEqual(reads, ['/api/v1/admin/activity-reviews/summaries']);
        await fits(teacher);
        if (await button(teacher, '展开导航').isVisible())
          await button(teacher, '展开导航').click();
        const nav = teacher.getByRole('navigation', { name: '后台导航' });
        assert.deepEqual(await nav.getByRole('group').evaluateAll(groups => groups.map(group =>
          [group.getAttribute('aria-label'), group.querySelectorAll('a').length])),
          [['工作概览', 2], ['审核办理', 5], ['人员与组织', 3], ['运行记录', 2]]);
        const inboxTitleSize = await teacher.getByRole('heading', { level: 1, name: '待办' })
          .evaluate((el) => getComputedStyle(el).fontSize);
        await teacher.clearConsoleMessages();
        for (const section of [
          '错账修复', '异常审核', '申诉与更正',
          '账号与角色', '学生档案', '账号与角色', '活动团队', '通知失败队列',
        ]) {
          const entry = link(nav, section);
          await entry.click();
          const title = teacher.getByRole('heading', { level: 1, name: section, exact: true });
          await visible(title);
          assert.equal(new URL(teacher.url()).pathname, await entry.getAttribute('href'));
          assert.deepEqual(await nav.locator('[aria-current="page"]').allTextContents(), [section]);
          if (section === '账号与角色') await visible(teacher.getByLabel('学生学号'));
          if (section === '学生档案') await visible(teacher.getByLabel('学号或姓名'));
          if (section === '活动团队') await visible(teacher.getByLabel('活动名称或编号'));
          if (section === '异常审核')
            assert.equal(await title.evaluate((el) => getComputedStyle(el).fontSize), inboxTitleSize);
          if (section === '错账修复') {
            const filter = teacher.getByRole('group', { name: '审核状态' });
            const pending = button(filter, '待审核');
            const all = button(filter, '全部');
            assert.equal(await all.getAttribute('aria-pressed'), 'true');
            await pending.click();
            await teacher.waitForURL('**/manage/corrections?group_status=pending_review');
            assert.equal(await pending.getAttribute('aria-pressed'), 'true');
            await teacher.reload();
            await visible(pending);
            if (await button(teacher, '展开导航').isVisible()) await button(teacher, '展开导航').click();
            assert.equal(await pending.getAttribute('aria-pressed'), 'true');
            await all.click();
            await teacher.waitForURL('**/manage/corrections');
            assert.equal(await all.getAttribute('aria-pressed'), 'true');
          }
          const empty = {
            错账修复: '当前没有修复申请',
            异常审核: '没有异常记录',
            申诉与更正: '当前没有反馈',
            通知失败队列: '当前条件下没有通知事件',
          }[section];
          if (empty) await visible(teacher.getByText(empty, { exact: true }));
          await fits(teacher);
        }
        // 生产构建可能捕获渲染异常并继续更新标题，开发模式则会留下上一页。
        const errors = (await teacher.consoleMessages()).filter(m => m.type() === 'error');
        assert.deepEqual(errors.map(m => m.text()), []);
        for (const [section, label, choice, key, value] of [
          ['时长审核', '批次状态', '系统校验失败', 'status', 'failed'],
          ['活动审核', '审核状态', '已批准', 'status', 'approved'],
          ['异常审核', '异常状态', '待审核', 'status', 'pending'],
          ['申诉与更正', '反馈状态', '处理中', 'appeal_status', 'in_review'],
          ['学生档案', '账号状态', '停用', 'status', 'inactive'],
        ]) {
          await link(nav, section).click();
          const group = teacher.getByRole('group', { name: label, exact: true });
          const before = await group.getByRole('button', { pressed: true }).innerText();
          await button(group, choice).click();
          await teacher.waitForURL((url) => url.searchParams.get(key) === value);
          assert.equal(await group.getByRole('button', { pressed: true }).innerText(), choice);
          await fits(teacher);
          await teacher.goBack();
          await visible(group.getByRole('button', { name: before, pressed: true, exact: true }));
        }
        await nav.getByRole('link', { name: '审计记录', exact: true }).click();
        await teacher.waitForURL('**/manage/audit');
        await visible(teacher.getByRole('heading', { name: '审计记录' }));
        await visible(teacher.getByLabel('操作者 ID'));
        await button(teacher, '查询').click();
        await visible(teacher.locator('table, .empty-state').first());
        await fits(teacher);
        await link(teacher, '全院日程').click();
        await visible(teacher.locator(width === 390 ? '.schedule-list' : '.chart-scroll'));
        await fits(teacher);
      }
    });

    await t.test('失败队列按版本重新排队并刷新投递结果', async () => {
      const participant = await db.student.findUniqueOrThrow({ where: {student_no: '0000000004'} });
      const pending = await db.activity.findUniqueOrThrow({where: {activity_code: demoActivities.pending.code}});
      const event = await db.notificationEvent.create({ data: {
        event_type: 'gathering_supplement', event_key: randomUUID(), activity_id: pending.id,
        resource_id: randomUUID(), status: 'failed', last_error: '源通知读取失败', attempt_count: 6,
        payload: { source_notice_id: randomUUID(), student_id: participant.id, registration_version: 1 },
      } });
      const firstPage = Array.from({ length: 20 }, () => ({
        id: randomUUID(), event_key: randomUUID(), resource_id: randomUUID(), event_type: 'gathering_supplement',
        status: 'failed', payload: {}, created_at: new Date(event.created_at.getTime() + 1000),
      }));
      await db.notificationEvent.createMany({ data: firstPage });
      try {
        await teacher.goto(admin + '/manage/failures?status=failed');
        await button(teacher, '下一页').click();
        await teacher.getByRole('link', { name: new RegExp(event.id.slice(0, 8)) }).click();
        await visible(teacher.getByText('源通知读取失败'));
        const trigger = button(teacher, '重新排队');
        assert.ok(await trigger.isDisabled());
        await teacher.getByLabel('重试原因').fill('核对来源后重新投递');
        await trigger.click();
        await visible(teacher.getByText('事件已重新排队'));
        await api.get(NoticeWorker).drain();
        await button(teacher, '刷新投递状态').click();
        await visible(teacher.locator('dd').filter({hasText:'已被替代'}));
        assert.equal(await db.notice.count({where:{source_event_id: event.id}}), 0);
        await link(teacher, '返回通知队列').click();
        await teacher.waitForURL(url => url.pathname === '/manage/failures' && !url.searchParams.has('page'));
        assert.equal(new URL(teacher.url()).search, '?status=failed', '末页清空后恢复有效页码并保留筛选');
        await visible(teacher.locator('.entry-list a'));
        assert.equal(await teacher.locator('.entry-list a').count(), 20);
        await visible(teacher.getByText('事件已重新排队'));
      } finally {
        await db.notificationEvent.deleteMany({where: {id: {in: [event.id, ...firstPage.map(row => row.id)]}}});
      }
    });

    await t.test('后台从失败队列重试活动结束事件，学生可读回收尾消息', async () => {
      const { codes } = await createScheduleDataset(db, { codePrefix: 'END-', titlePrefix: '收尾通知验收', date: '2020-01-02', count: 1 });
      const activity = await db.activity.update({ where: { activity_code: codes[0] }, data: { status: 'completed' } });
      const recipient = await db.student.findUniqueOrThrow({ where: { student_no: '0000000003' } });
      const title = '收尾通知验收 1';
      await db.notificationEvent.create({ data: {
        event_type: 'activity_completed', event_key: 'activity_completed:' + activity.id,
        activity_id: activity.id, resource_id: activity.id, status: 'failed', attempt_count: 6,
        payload: { activity_title: title, recipient_student_ids: [recipient.id] },
      } });
      await teacher.goto(admin);
      await link(teacher, '通知失败队列').click();
      await teacher.getByRole('link', { name: /活动结束.*投递失败/ }).click();
      await visible(teacher.getByText(activity.id, { exact: true }));
      await teacher.getByLabel('重试原因').fill('核对收尾接收名单');
      await button(teacher, '重新排队').click();
      await visible(teacher.getByText('事件已重新排队'));
      await api.get(NoticeWorker).drain();
      await button(teacher, '刷新投递状态').click();
      await visible(teacher.getByRole('definition').filter({ hasText: /^已投递$/ }));
      await link(joined, '通知').click();
      await link(joined, title + '已结束').click();
      await visible(joined.getByRole('heading', { name: title + '已结束' }));
      assert.equal(await button(joined, '确认收到').count(), 0);
      await joined.goto(web + '/managed/' + activity.id + '/notices?compose=gathering');
      await visible(joined.getByText('仅已发布且尚未收尾的活动可发布集合信息'));
      await link(joined, '返回通知列表').click();
      await visible(joined.getByRole('link', { name: new RegExp(title + '已结束') }));
      assert.equal(await link(joined, '发布集合信息').count(), 0);
    });

    await t.test('公开地点获批后更新，学生确认变更，负责人可刷新回执', async () => {
      await student.setViewportSize({ width: 390, height: 900 });
      await student.goto(web);
      await link(student, demoActivities.open.title).click();
      const location = student.locator('dd').filter({ hasText: '沙河校区 · 活动室' });
      await visible(location);
      assert.equal(await location.innerText(), '沙河校区 · 活动室 A');
      await owner.goto(web + '/managed/' + first.id + '/edit');
      await visible(button(owner, '保存草稿'));
      assert.ok(await button(owner, '保存草稿').isDisabled());
      const oldContent = first.revisions[0].content;
      await owner.getByLabel('活动地点', { exact: true }).fill('活动室 B');
      await button(owner, '保存草稿').click();
      await visible(owner.getByText('草稿已保存', { exact: true }));
      const savedContent = (await db.activityRevision.findFirstOrThrow({
        where: { activity_id:first.id }, orderBy: { revision:'desc' },
      })).content;
      for (const key of ['schedule','registration_opens_at','registration_closes_at','hours_import_date'])
        assert.deepEqual(savedContent[key], oldContent[key]);
      await button(owner, '提交审核').click();
      await visible(owner.getByText('已送审，内容已冻结'));
      await student.reload();
      await visible(location);
      assert.equal(await location.innerText(), '沙河校区 · 活动室 A');
      // A failed connection check must leave the signed-in reviewer's write token intact.
      await teacher.route(url => ['/api/v1/me', '/api/v1/auth/csrf'].includes(url.pathname),
        route => route.abort('failed'), { times: 1 });
      await teacher.reload();
      await visible(teacher.getByRole('heading', { name: '连接失败' }));
      await button(teacher, '重试').click();
      await link(teacher, '全院日程').click();
      await button(teacher.getByRole('group', { name: '审核状态' }), '待审核').click();
      await teacher.goto(admin + '/schedule?date=' + firstDate + '&pending=1&unit=week');
      await button(teacher, demoActivities.open.title).click();
      await link(teacher, '查看待审版本').click();
      await visible(teacher.getByRole('heading', { name: '逐字段差异' }));
      await visible(teacher.getByText(/活动室 A → 活动室 B/));
      await button(teacher, '批准发布').click();
      await visible(teacher.getByText('已批准发布', { exact: true }));
      await student.goto(web);
      await visible(student.getByText(/· 活动室 B/));
      await link(student, demoActivities.open.title).click();
      await visible(location);
      assert.equal(await location.innerText(), '沙河校区 · 活动室 B');

      // 种子名单中 0000000004 已录取，0000000001 尚未报名。
      await api.get(NoticeWorker).drain();
      await helper.goto(web + '/activities/' + first.id);
      await visible(button(helper, '展开通知'));
      assert.equal(await helper.locator('.notice-body').count(), 0);
      await link(helper, '查看通知列表').click();
      await helper.waitForURL(url => url.pathname === '/notices' && url.searchParams.get('activity_id') === first.id);
      await helper.setViewportSize({ width: 1440, height: 900 });
      await visible(helper.getByText('仅看「' + demoActivities.open.title + '」的通知'));
      const scopedNotices = helper.url();
      await link(helper, '查看所有活动通知').click();
      await helper.waitForURL(url => !url.searchParams.has('activity_id'));
      await helper.goto(scopedNotices);
      await link(helper, '全部 1').click();
      const inbox = helper.locator('.summary-list');
      await visible(inbox.getByText(/活动地点：活动室 A → 活动室 B/));
      await capture(helper, 'notice-summary');
      const readingWidth = (await inbox.boundingBox()).width;
      await helper.setViewportSize({ width: 1920, height: 1080 });
      assert.equal((await inbox.boundingBox()).width, readingWidth);
      await fits(helper);
      await link(helper, '未读 1').click();
      const search = helper.getByRole('searchbox', { name: '搜索通知' });
      await search.fill('不存在的地点');
      await visible(helper.getByText('暂无匹配通知'));
      await search.fill('活动室 B');
      await visible(inbox.getByText(/活动地点：活动室 A → 活动室 B/));
      await search.fill('');
      await link(helper, '全部 1').click();
      await helper.getByRole('link', { name: new RegExp(demoActivities.open.title + '安排有调整') }).click();
      await visible(helper.getByText(/活动地点：活动室 A → 活动室 B/));
      await owner.goto(web + '/managed/' + first.id);
      await link(owner, '通知与现场').click();
      await owner.getByRole('link', { name: new RegExp(demoActivities.open.title + '安排有调整') }).click();
      await pickOption(owner, '回执范围', '全部接收人');
      const receipt = owner.getByRole('row').filter({ hasText: '0000000004' });
      await visible(receipt.getByText('已读未确认', { exact: true }));
      assert.ok(await owner.locator('.record-list-pane').isVisible());
      await owner.setViewportSize({ width: 390, height: 844 });
      assert.equal(await owner.locator('.record-list-pane').isVisible(), false);
      await fits(owner);
      await link(helper, '查看活动详情').click();
      await link(helper, '返回通知详情').click();
      await link(helper, '返回通知').click();
      await link(helper, '待确认 1').click();
      await visible(link(helper, '未读 0'));
      await button(helper, '确认收到').click();
      await visible(helper.getByText('已确认收到，负责人可在回执里看到'));
      await visible(link(helper, '待确认 0'));
      await visible(helper.getByText('没有待确认的通知'));
      await button(owner, '刷新回执').click();
      await visible(receipt.getByText('已确认', { exact: true }));
      await button(owner, '导出回执').click();
      const exportDownload = owner.waitForEvent('download');
      await button(owner, '下载回执文件').click();
      const exportFile = await exportDownload;
      assert.match(exportFile.suggestedFilename(), /通知回执/);
      await fits(owner);
      await fits(helper);
    });

    await t.test('协作者被移出后，旧窗口切换回执范围和处理退出申请均被拒绝', async (t) => {
      const requests = await helper.context().newPage();
      requests.setDefaultTimeout(8000);
      t.after(() => requests.close());
      const base = web + '/managed/' + first.id;
      const registration = await db.registration.findFirstOrThrow({
        where: { activity_id: first.id, status: 'accepted' },
      });
      const request = await db.exitRequest.create({
        data: { registration_id: registration.id, reason: '旧窗口权限核对' },
      });
      t.after(() => db.exitRequest.delete({ where: { id: request.id } }));
      await requests.goto(base + '/requests/' + request.id + '?kind=exit');
      const approve = button(requests, '批准退出');
      await visible(approve);
      await visible(requests.getByText(request.reason, { exact: true }));
      await helper.goto(base + '/notices');
      await helper.getByRole('link', { name: new RegExp(demoActivities.open.title + '安排有调整') }).first().click();
      await visible(helper.locator('.receipt-summary'));
      const { account_id } = await db.student.findUniqueOrThrow({ where: { student_no: '0000000004' } });
      const member = await db.activityMember.delete({ where: { activity_id_account_id: { activity_id: first.id, account_id } } });
      t.after(() => db.activityMember.create({ data: member }));
      const [receipts] = await Promise.all([
        helper.waitForResponse(response => new URL(response.url()).pathname.endsWith('/receipts') &&
          response.request().method() === 'GET'),
        pickOption(helper, '回执范围', '全部接收人'),
      ]);
      assert.equal(receipts.status(), 404);
      const decisionPath = '/api/v1/organizer/exit-requests/' + request.id + '/decision';
      const [decision] = await Promise.all([
        requests.waitForResponse(response => new URL(response.url()).pathname === decisionPath &&
          response.request().method() === 'POST'),
        approve.click(),
      ]);
      assert.equal(decision.status(), 404);
      for (const page of [helper, requests]) {
        await visible(page.getByText(lostTeamMessage, { exact: true }));
        assert.equal(await page.locator('.section-heading .state-chip').count(), 0);
      }
      assert.equal(await helper.locator('.notice-body').count(), 0);
      assert.equal(await approve.count(), 0);
      assert.equal(await requests.getByText(request.reason, { exact: true }).count(), 0);
      const unchanged = await db.exitRequest.findUniqueOrThrow({ where: { id: request.id } });
      assert.equal(unchanged.status, 'pending');
      assert.equal(unchanged.version, request.version);
      assert.equal((await db.registration.findUniqueOrThrow({ where: { id: registration.id } })).status, 'accepted');
    });

    await t.test('角标读取卡住后下一轮恢复，迟到的旧计数不能覆盖', async () => {
      const page = await student.context().newPage();
      try {
        await page.clock.install();
        await page.addInitScript(() => {
          const fetch = window.fetch.bind(window);
          let reads = 0;
          window.fetch = async (input, init) => {
            const response = await fetch(input, init);
            const url = new URL(response.url);
            if (!response.ok || !url.pathname.endsWith('/me/notices') || url.searchParams.get('counts_only') !== 'true') return response;
            const body = await response.json();
            body.data.inbox_counts.attention = ++reads;
            // 已经收到旧响应，故意延迟交付给组件，模拟取消后仍迟到的结果。
            if (reads === 1) await new Promise(resolve => { window.finishOldBadge = resolve; });
            return Response.json(body);
          };
        });
        await page.goto(web);
        await page.waitForFunction(() => typeof window.finishOldBadge === 'function');
        await page.clock.fastForward(31_000);
        await page.clock.fastForward(30_000);
        const latest = page.locator('.notice-badge').getByText('2', { exact: true });
        await visible(latest);
        await page.evaluate(() => window.finishOldBadge());
        await settleRender(page);
        assert.equal(await latest.count(), 1);
      } finally { await page.close(); }
    });

    await t.test('发布活动通知，收件箱去重提醒与筛选切换', async () => {
      await helper.clock.install();
      await helper.goto(web + '/notices');
      await visible(link(helper, '待确认 0'));
      await owner.goto(web + '/managed/' + first.id + '/notices');
      await link(owner, '发布通知').click();
      await owner.getByLabel('通知标题').fill('请带志愿者证件');
      await owner.getByLabel('通知正文').fill('请在签到时出示证件。');
      await pickOption(owner, '接收范围', '全部有效报名人员');
      await button(owner, '发布').click();
      await visible(owner.getByText('接收 1 人 · 待跟进 1 人'));

      const badge = helper.locator('.notice-badge');
      await helper.clock.fastForward(60_000);
      await visible(badge.getByText('1', { exact: true }));
      const notice = link(helper, '请带志愿者证件 · 查看通知');
      await visible(notice);
      await link(helper, '未读 1').click();
      await helper.locator('[aria-busy="false"]').waitFor();
      // 全部另含已确认的地点变更；待确认应只显示本次发布的提醒。
      const slow = await holdResponse(helper, url => url.pathname.endsWith('/me/notices') &&
        url.searchParams.get('page_size') === '10' && !url.searchParams.has('unread_only') &&
        !url.searchParams.has('unacknowledged_only'));
      await link(helper, '全部 2').click();
      await slow.received;
      assert.ok(await helper.locator('[inert] a[aria-label="请带志愿者证件 · 查看通知"]').isVisible());
      await link(helper, '待确认 1').click();
      await helper.locator('[aria-busy="false"]').waitFor();
      await slow.release();
      await settleRender(helper);
      assert.deepEqual(await helper.locator('.summary-list .summary-name strong').allTextContents(), ['请带志愿者证件']);

      for (const width of [1440, 390]) {
        await helper.setViewportSize({ width, height: 900 });
        await fits(helper);
        const badgeBox = await badge.boundingBox();
        const anchor = await badge.locator('..').boundingBox();
        assert.ok(badgeBox.x >= anchor.x && badgeBox.x + badgeBox.width <= anchor.x + anchor.width);
        const action = button(helper, '确认收到');
        const ackBox = await action.boundingBox(), viewBox = await notice.boundingBox();
        assert.ok(ackBox.x >= viewBox.x + viewBox.width || ackBox.y >= viewBox.y + viewBox.height);
        assert.ok(ackBox.height >= (width === 390 ? 44 : 32));
      }
      await helper.setViewportSize({ width: 1440, height: 900 });
      await notice.click();
      const openedNotice = helper.getByRole('heading', { name: '请带志愿者证件', exact: true }).locator('..');
      await visible(openedNotice.getByText('已读未确认', { exact: true }));
      await visible(badge.getByText('1', { exact: true }));
      const personal = { account: { username: '0000000004' }, role: { in: ['student', 'organizer'] } };
      const grants = await db.roleGrant.findMany({ where: personal });
      const detail = await helper.context().newPage();
      await detail.goto(web + '/activities/' + first.id);
      await button(detail, '展开通知').click();
      await visible(detail.getByText('请在签到时出示证件。', { exact: true }));
      await db.roleGrant.deleteMany({ where: personal });
      try {
        const delayedIdentity = await holdResponse(detail, '**/api/v1/me');
        await button(detail, '确认收到').click();
        await delayedIdentity.received;
        try {
          await visible(detail.getByText('当前身份无法读取通知', { exact: false }));
          assert.equal(await detail.locator('.notice-body, .notice-badge').count(), 0);
          assert.equal(await button(detail, '确认收到').count(), 0);
        } finally { await delayedIdentity.release(); }
        const late = await holdResponse(helper, '**/api/v1/me');
        const failed = helper.waitForResponse(response => response.url().endsWith('/ack'));
        await button(helper, '确认收到').click();
        assert.equal((await failed).status(), 403);
        await late.received;
        try {
          await settleRender(helper);
          assert.ok(await helper.getByRole('heading', { name: '通知', exact: true }).isVisible());
          assert.equal(await openedNotice.count(), 0, '身份复核尚未返回时，失权通知正文应立即清除');
          assert.equal(await helper.locator('.notice-queue a').count(), 0);
          assert.equal(await badge.count(), 0);
        } finally { await late.release(); }
      } finally {
        await db.roleGrant.createMany({ data: grants });
        await detail.close();
      }
      await helper.reload();
      await visible(openedNotice.getByText('已读未确认', { exact: true }));

      // 同人重新登录轮换会话，原标签需核对后手动确认。
      const csrf = await helper.request.get(web + '/api/v1/auth/csrf');
      const rotated = await helper.request.post(web + '/api/v1/auth/login', {
        headers: { 'X-CSRF-Token': (await csrf.json()).data.csrf_token }, data: { username: '0000000004', password },
      });
      assert.equal(rotated.status(), 200);
      await button(helper, '确认收到').click();
      await visible(helper.getByText('会话已更新，请核对后重试'));
      assert.ok(await openedNotice.getByText('已读未确认', { exact: true }).isVisible());
      await link(helper, '返回通知').click();
      await link(helper, '全部 2').click();
      const releaseAck = Promise.withResolvers();
      await helper.route('**/me/notices/*/ack', async route => {
        await releaseAck.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await button(helper, '确认收到').click();
        await link(helper, '待确认 1').click();
        await helper.locator('[aria-busy="false"]').waitFor();
        await visible(notice);
      } finally {
        releaseAck.resolve();
      }
      await badge.waitFor({ state: 'detached' });
      await visible(link(helper, '待确认 0'));
      await visible(helper.getByText('没有待确认的通知'));
      assert.equal(await button(helper, '确认收到').count(), 0);
      await button(owner, '刷新回执').click();
      await visible(owner.getByText('接收 1 人 · 待跟进 0 人'));

      await link(owner, '发布通知').click();
      await owner.getByLabel('通知标题').fill('签到处开放时间');
      await owner.getByLabel('通知正文').fill('上午八点开放。');
      await owner.getByLabel('需要学生确认').uncheck();
      await button(owner, '发布').click();
      await visible(owner.getByText('0000000004', { exact: true }));
      // 同一浏览器会话切换身份，登录后的首次计数必须来自新账号。
      await helper.goto(web);
      await visible(badge.getByText('1', { exact: true }));
      for (const account of ['0000000001', '0000000004']) {
        await button(helper, '退出登录').click();
        await helper.getByLabel('账号', { exact: true }).fill(account);
        await helper.getByLabel('当前密码').fill(password);
        const counted = helper.waitForResponse(url => url.url().includes('/me/notices?') && url.status() === 200);
        await button(helper, '登录').click();
        await counted;
        if (account === '0000000001') assert.equal(await badge.count(), 0);
        else await visible(badge.getByText('1', { exact: true }));
      }
      await link(helper, '通知').click();
      await helper.getByRole('searchbox', { name: '搜索通知' }).fill('不存在的通知');
      await visible(helper.getByText('暂无匹配通知'));
      assert.ok(await badge.isVisible());
      await helper.getByRole('searchbox', { name: '搜索通知' }).fill('');
      await link(helper, '签到处开放时间').click();
      await badge.waitFor({ state: 'detached' });
      assert.equal(await button(helper, '确认收到').count(), 0);
      await button(owner, '刷新回执').click();
      await visible(owner.getByRole('cell', { name: '已读', exact: true }));
    });

    // 单人回执核对结束后再扩充名单，后续通知、跨页决定和退出复核共用这批报名。
    const fixtureStatuses = [
      ...Array(9).fill('submitted'), ...Array(17).fill('accepted'),
      ...Array(6).fill('waitlisted'), 'rejected', 'rejected', 'withdrawn', ...Array(15).fill('submitted'),
    ];
    const roster = await seedStudents(db, fixtureStatuses.map((_, index) => ({
      username: String(1000 + index).padStart(10, '0'), display_name: '名单测试' + (index + 1), password_hash: 'fixture',
    })));
    const registrations = roster.map(({ id }, index) => ({
      id: randomUUID(), activity_id: first.id, student_id: id, status: fixtureStatuses[index],
      submitted_at: new Date(Date.UTC(2026, 10, 10, index)),
    }));
    await db.registration.createMany({ data: registrations });

    await t.test('确认后回读失败只重读，两端末页清空时保留通知和回执筛选', async t => {
      const prefix = '分页核对通知', now = Date.now();
      const studentId = (await db.student.findUniqueOrThrow({ where: { student_no: '0000000001' } })).id;
      const others = roster.slice(0, 20);
      const notices = Array.from({ length: 11 }, (_, i) => ({
        id: randomUUID(), activity_id: first.id, title: prefix + (i + 1), body: '请核对安排',
        notice_kind: 'other', information_version: 110 - i, published_at: new Date(now - i),
      }));
      const last = notices.at(-1);
      await db.notice.createMany({ data: notices });
      t.after(() => db.notice.deleteMany({ where: { id: { in: notices.map(n => n.id) } } }));
      await db.noticeReceipt.createMany({ data: [
        ...notices.map(n => ({ notice_id: n.id, student_id: studentId })),
        ...others.map(row => ({ notice_id: last.id, student_id: row.id })),
      ] });
      await owner.goto(web + '/managed/' + first.id + '/notices');
      await button(owner, '下一页').click();
      await owner.getByText(last.title, { exact: true }).click();
      await pickOption(owner, '回执范围', '全部接收人');
      await pickOption(owner, '回执范围', '待跟进');
      const pane = owner.locator('.record-detail-pane');
      await button(pane, '下一页').click();
      await owner.waitForURL(url => url.searchParams.get('receipt_page') === '2');
      await visible(pane.locator('tbody tr'));
      await student.goto(web);
      await link(student, '通知').click();
      await student.getByRole('searchbox', { name: '搜索通知' }).fill(prefix);
      await link(student, '待确认 11').click();
      await button(student, '下一页').click();
      await visible(student.getByText(last.title, { exact: true }));
      const writes = requestsMatching(t, student, req => req.url().endsWith('/ack'));
      await student.route(url => url.pathname.endsWith('/me/notices') && url.searchParams.get('q') === prefix,
        route => route.abort('failed'), { times: 1 });
      await button(student, '确认收到').click();
      await visible(student.getByText('已确认收到，负责人可在回执里看到'));
      await button(student, '重新读取').click();
      await visible(link(student, '待确认 10'));
      await button(owner, '刷新回执').click();
      await visible(owner.getByText('接收 21 人 · 待跟进 20 人'));
      await student.locator('.summary-list li').nth(9).waitFor();
      await pane.locator('tbody tr').nth(19).waitFor();
      assert.equal(writes.length, 1);
      assert.deepEqual(Object.fromEntries(new URL(student.url()).searchParams), { pending: '1', search: prefix });
      assert.deepEqual(Object.fromEntries(new URL(owner.url()).searchParams), { receipts: 'pending', notice_page: '2' });
      await visible(student.getByText('已确认收到，负责人可在回执里看到'));

      await student.goto(web + '/activities/' + first.id);
      const pending = student.getByRole('region', { name: '本活动待确认通知' });
      await visible(pending.getByText('本活动有 10 条通知待确认'));
      await button(pending, '展开通知').click();
      await visible(pending.getByText(prefix + '1', { exact: true }));
      await button(pending, '下一页').click();
      await visible(pending.getByText(prefix + '2', { exact: true }));
      await student.route(url => url.searchParams.get('activity_id') === first.id && url.searchParams.has('counts_only'),
        route => route.abort('failed'), { times: 1 });
      await button(pending, '确认收到').click();
      await visible(pending.getByText('已确认收到，负责人可在回执里看到'));
      await button(pending, '重读通知').click();
      await visible(pending.getByText('本活动有 9 条通知待确认'));
      assert.equal(writes.length, 2);
      assert.equal(await db.noticeReceipt.count({ where: { student_id: studentId, read_at: { not: null },
        notice_id: { in: notices.map(n => n.id) } } }), 3, '仅标记点开的两条与此前在收件箱确认的一条');

      const prior = await db.registration.create({ data: { activity_id: first.id, student_id: studentId, status: 'withdrawn' } });
      t.after(() => db.registration.delete({ where: { id: prior.id } }));
      await link(student.locator('.activity-detail'), '我的参与').click();
      await link(student, '查看全部参与').click();
      await visible(student.getByText('9 条通知待确认', { exact: true }));
      await button(student, '查看参与').click();
      await visible(button(pending, '展开通知'));
      assert.equal(await db.noticeReceipt.count({ where: { student_id: studentId, read_at: null,
        notice_id: { in: notices.map(n => n.id) } } }), 8);
      const badge = student.locator('.notice-badge [aria-hidden=true]');
      const before = Number(await badge.textContent());
      await student.route(url => url.pathname.endsWith('/me/notices') && url.searchParams.get('activity_id') === first.id,
        route => route.abort('failed'), { times: 1 });
      await button(pending, '展开通知').click();
      await visible(link(student, '查看本活动时长'));
      await button(pending, '重读通知').click();
      await button(pending, '下一页').click();
      await visible(pending.getByText(prefix + '3', { exact: true }));
      await button(pending, '下一页').click();
      await visible(pending.getByText(prefix + '4', { exact: true }));
      await button(pending, '确认收到').click();
      await visible(student.getByText('8 条通知待确认', { exact: true }));
      await visible(student.locator('.notice-badge').getByText(String(before - 1), { exact: true }));
      assert.equal(writes.length, 3);
    });

    await t.test('指定通知接收人可跨页勾选，回执只含所选学生', async () => {
      await owner.goto(web + '/managed/' + first.id + '/notices');
      await link(owner, '发布通知').click();
      await owner.getByLabel('通知标题').fill('分组签到');
      await owner.getByLabel('通知正文').fill('请到第二签到点。');
      await pickOption(owner, '接收范围', '指定人员');
      const picker = owner.getByRole('group', { name: '选择接收人' });
      const choice = picker.locator('.choices label').nth(1);
      await choice.getByRole('checkbox').check();
      await pickOption(owner, '接收范围', '已录取人员');
      await pickOption(owner, '接收范围', '指定人员');
      await visible(picker.getByText('已选 0 人'));
      assert.equal(await button(owner, '发布').isEnabled(), false);
      const expected = [];
      for (const page of [1, 2]) {
        if (page === 2) await button(picker, '下一页').click();
        await choice.getByRole('checkbox').check();
        expected.push(await choice.locator('small').innerText());
      }
      const staleChoice = picker.locator('.choices label').nth(2);
      await staleChoice.getByRole('checkbox').check();
      const student_no = await staleChoice.locator('small').innerText();
      const stale = await db.registration.findFirstOrThrow({ where: { activity_id: first.id, student: { student_no } } });
      await db.registration.update({ where: { id: stale.id }, data: { status: 'withdrawn' } });
      try {
        await button(owner, '发布').click();
        await visible(owner.getByRole('alert').filter({ hasText: student_no }));
        await visible(picker.getByText('已选 2 人'));
        assert.ok(await staleChoice.getByRole('checkbox').isDisabled());
      } finally {
        await db.registration.update({ where: { id: stale.id }, data: { status: stale.status } });
      }
      const { response } = await loseWriteResponse(owner, '/organizer/activities/' + first.id + '/notices', 201,
        () => button(owner, '发布').click());
      const publishedId = (await response.json()).data.id;
      await visible(owner.locator('.publish-form [role=alert]'));
      await button(owner, '发布').click();
      await visible(owner.getByText('接收 2 人 · 待跟进 2 人'));
      assert.equal(new URL(owner.url()).pathname, '/managed/' + first.id + '/notices/' + publishedId);
      for (const number of expected)
        await visible(owner.getByRole('cell', { name: number, exact: true }));
      const sent = owner.url();
      const previous = await db.incident.count();
      const move = button(owner, '为本次指定接收人登记异常');
      await owner.route(url => url.pathname.endsWith('/participants') && url.searchParams.has('student_ids'),
        route => route.abort('failed'), { times: 1 });
      await move.click();
      await visible(owner.getByRole('alert'));
      await move.click();
      await visible(owner.getByText('核对本次指定接收人'));
      for (const number of expected) await visible(owner.getByLabel(new RegExp(number + '的材料')));
      assert.equal(await owner.locator('input[type=file]').count(), 2);
      assert.ok(await button(owner, '提交登记').isDisabled());
      assert.equal(await db.incident.count(), previous);
      await button(owner, '移除 ' + expected[0]).click();
      assert.equal(await owner.locator('input[type=file]').count(), 1);
      await owner.goto(web + '/managed/' + first.id + '/attendance');
      const nav = owner.getByRole('navigation', { name: '活动工作区' });
      for (const width of [390, 1440]) {
        await owner.setViewportSize({ width, height: 900 });
        await visible(button(owner, '登记异常'));
        assert.equal(await link(nav, '异常登记').getAttribute('aria-current'), 'page');
        assert.equal(await link(nav, '通知与现场').getAttribute('aria-current'), 'location');
        assert.equal(await owner.locator('input[type=file]').count(), 0);
        await fits(owner);
      }
      await owner.goto(sent);
      await visible(owner.getByText('接收 2 人 · 待跟进 2 人'));
      assert.equal(await move.count(), 0);
      assert.equal(await db.notice.count({ where: { activity_id: first.id, title: '分组签到' } }), 1);
    });

    await t.test('集合信息从负责人首发、学生确认到换版，过期草稿可重读复核', async t => {
      await owner.setViewportSize({ width: 1440, height: 900 });
      await link(owner, '我的管理活动').click();
      await link(owner, demoActivities.open.title).click();
      await link(owner, '通知与现场').click();
      await link(owner, '发布集合信息').click();
      await owner.getByLabel('通知标题').fill('集合地点');
      await owner.getByLabel('通知正文').fill('请到东门集合');
      await button(owner, '发布').click();
      const receipt = owner.getByRole('row').filter({ hasText: '0000000004' });
      await visible(receipt.getByText('未读', { exact: true }));
      const firstNotice = owner.url();
      const activity = await helper.context().newPage();
      t.after(() => activity.close());
      await activity.setViewportSize({ width: 390, height: 844 });
      await activity.goto(web + '/activities/' + first.id);
      const pending = activity.getByRole('region', { name: '本活动待确认通知' });
      await visible(button(pending, '展开通知'));
      await helper.goto(web);
      await link(helper, '通知').click();
      await link(helper, '集合地点 · 查看通知').click();
      await visible(helper.getByRole('heading', { name: '集合地点' }));
      await button(owner, '刷新回执').click();
      await visible(receipt.getByText('已读未确认', { exact: true }));
      await button(helper, '确认收到').click();
      await visible(helper.getByText('已确认收到，负责人可在回执里看到'));
      await button(owner, '刷新回执').click();
      await visible(owner.getByText('本版首发接收 18 人 · 待跟进 17 人'));
      assert.equal(await receipt.count(), 0);

      await link(owner, '更新当前集合信息').click();
      await visible(owner.getByLabel('通知正文'));
      assert.equal(await owner.getByLabel('通知正文').inputValue(), '请到东门集合');
      // Existing gathering text is the initial value; restoring it leaves a clean form.
      await owner.getByLabel('通知正文').fill('暂定集合安排');
      await button(owner, '取消').click();
      await button(owner.getByRole('dialog', { name: '放弃未保存的内容？' }), '继续编辑').click();
      assert.equal(await owner.getByLabel('通知正文').inputValue(), '暂定集合安排');
      await owner.getByLabel('通知正文').fill('请到东门集合');
      await button(owner, '取消').click();
      await link(owner, '更新当前集合信息').click();
      await visible(owner.getByLabel('通知正文'));
      const stale = await owner.context().newPage();
      t.after(() => stale.close());
      await stale.goto(owner.url());
      await stale.getByLabel('通知正文').fill('尚未提交的集合安排');
      await owner.getByLabel('通知正文').fill('集合地点调整到西门');
      const old = await holdResponse(activity, url => url.pathname.endsWith('/me/notices') && url.searchParams.has('activity_id'));
      await activity.evaluate(() => window.dispatchEvent(new Event('focus')));
      await old.received;
      await button(owner, '发布').click();
      await visible(owner.getByText('本版首发接收 18 人 · 待跟进 18 人'));
      await button(stale, '发布').click();
      await visible(button(stale, '重读当前集合信息'));
      assert.ok(await button(stale, '发布').isDisabled());
      await button(stale, '重读当前集合信息').click();
      await visible(stale.getByRole('status').filter({ hasText: '集合地点调整到西门' }));
      assert.equal(await stale.getByLabel('通知正文').inputValue(), '尚未提交的集合安排');

      await helper.goto(web);
      await link(helper, '通知').click();
      const notices = helper.locator('.summary-list li').filter({ hasText: '集合地点' });
      await visible(notices.filter({ hasText: '第 1 版' }).getByText('已被替代'));
      await visible(button(notices.filter({ hasText: '第 2 版' }), '确认收到'));
      await owner.goto(firstNotice);
      await visible(receipt.getByText('已确认', { exact: true }));
      await link(owner, '查看当前集合回执 · 第 2 版').click();
      await visible(receipt.getByText('未读', { exact: true }));
      try {
        await activity.evaluate(() => window.dispatchEvent(new Event('focus')));
        await button(pending, '展开通知').click();
        await visible(pending.getByText('集合地点调整到西门'));
        await visible(pending.getByText(/第 2 版/));
        await fits(activity);
      } finally { await old.release(); }
      await settleRender(activity);
      assert.equal(await pending.getByText('请到东门集合').count(), 0);
      await button(owner, '刷新回执').click();
      await visible(receipt.getByText('已读未确认', { exact: true }));
      await button(pending, '确认收到').click();
      await visible(pending.getByText('已确认收到，负责人可在回执里看到'));
      await helper.evaluate(() => window.dispatchEvent(new Event('focus')));
      await visible(notices.filter({ hasText: '第 2 版' }).getByText('已确认'));
      await button(owner, '刷新回执').click();
      await visible(owner.getByText('本版首发接收 18 人 · 待跟进 17 人'));
    });

    await t.test('编辑中恢复焦点和网络后保留输入，后台核验失败时暂停保存', async () => {
      await owner.goto(web + '/managed/' + first.id + '/edit');
      const title = owner.getByLabel('活动标题', { exact: true });
      await title.fill('尚未保存的标题');
      const verified = owner.waitForResponse((r) =>
        r.url().endsWith('/organizer/activities/' + first.id),
      );
      await focusPage(owner);
      await verified;
      assert.equal(await title.inputValue(), '尚未保存的标题');
      // 只中断成员复核请求，保留正在编辑的表单。
      const membership = '**/organizer/activities/' + first.id + '/members';
      await owner.route(membership, (route) => route.abort('internetdisconnected'));
      try {
        await focusPage(owner);
        await visible(owner.getByRole('alert'));
        assert.equal(await title.inputValue(), '尚未保存的标题');
        assert.equal(await button(owner, '保存草稿').isEnabled(), false);
      } finally {
        await owner.unroute(membership);
      }
      await button(owner, '重试').click();
      await visible(owner.getByRole('button', { name: '保存草稿', disabled: false }));
      assert.equal(await title.inputValue(), '尚未保存的标题');
      await link(owner, '返回我的管理活动').click();
      await visible(owner.getByRole('dialog', {name: '放弃未保存的内容？'}));
      const membershipKey = { activity_id: first.id, account_id: first.revisions[0].created_by };
      const removed = await db.activityMember.delete({where:{activity_id_account_id:membershipKey}});
      try {
        await focusPage(owner);
        await visible(owner.getByText(lostTeamMessage));
        assert.equal(await title.count(), 0);
        assert.equal(await owner.getByRole('dialog').count(), 0);
      } finally {
        await db.activityMember.create({data: removed});
      }
    });

    await t.test('新草稿只进入编辑送审，取消保留草稿、确认后从列表移除', async () => {
      await owner.goto(web + '/managed/new');
      await owner.getByLabel('活动标题', {exact:true}).fill('草稿删除演示');
      await link(owner, '返回活动管理').click();
      await button(owner.getByRole('dialog', {name:'放弃未保存的内容？'}), '继续编辑').click();
      assert.equal(await owner.getByLabel('活动标题', {exact:true}).inputValue(), '草稿删除演示');
      const save = await holdResponse(owner, url => url.pathname === '/api/v1/organizer/activities');
      await button(owner,'保存草稿').click();
      try {
        await save.received;
        await link(owner, '返回活动管理').click();
        await button(owner.getByRole('dialog', { name: '正在提交，确定离开？' }), '确认离开').click();
        await visible(link(owner, '草稿删除演示'));
      } finally { await save.release(); }
      await settleRender(owner);
      assert.equal(new URL(owner.url()).pathname, '/managed', '离开的编辑器不会在保存返回后抢占导航');
      await link(owner, '草稿删除演示').click();
      await owner.waitForURL(/\/managed\/[^/]+\/edit$/);
      await visible(owner.getByRole('heading',{name:'活动编辑与送审'}));
      assert.equal(await owner.getByRole('navigation',{name:'活动工作区'}).count(),0);
      const editUrl = owner.url();
      assert.equal(await button(owner, '取消活动').count(), 0);
      const draftId = new URL(editUrl).pathname.split('/')[2];
      await teacher.goto(admin + '/manage/teams/' + draftId);
      await visible(teacher.getByRole('heading', { name: '草稿删除演示', exact: true }));
      assert.equal(await button(teacher, '取消活动').count(), 0);
      await owner.goto(editUrl.replace(/edit$/, 'roster'));
      await owner.waitForURL(editUrl);
      await link(owner,'返回我的管理活动').click();
      const row = owner.getByRole('listitem').filter({has:link(owner,'草稿删除演示')});
      await visible(row);
      assert.equal(new URL(await link(row,'编辑送审').getAttribute('href'),web).href,editUrl);
      assert.equal(new URL(await link(row,'草稿删除演示').getAttribute('href'),web).href,editUrl);
      assert.equal(await link(row,'异常登记').count(),0);
      assert.equal(await link(row,'报名名单').count(),0);
      await button(row,'删除').click();
      const dialog=owner.getByRole('dialog',{name:'删除草稿'});
      await visible(dialog.getByText(/确定删除「草稿删除演示」/));
      await button(dialog,'取消').click();
      await visible(row);
      await button(row,'删除').click();
      await button(dialog,'确认删除').click();
      await visible(owner.getByText('已删除草稿「草稿删除演示」',{exact:true}));
      await row.waitFor({state:'detached'});
      await owner.goto(editUrl);
      await visible(owner.getByText('当前账号无法访问此活动',{exact:true}));
    });

    await t.test('管理活动的第二页及三种子页面保留来源', async () => {
      const revision = first.revisions[0];
      await owner.goto(web + '/managed');
      await visible(link(owner, demoActivities.open.title));
      assert.equal(await button(owner, '下一页').count(), 0);
      await seedActivities(db, Array.from({ length: 20 }, (_, i) => ({
        code: 'TEST-' + String(i + 1).padStart(2, '0'), ownerId: revision.created_by,
        status: i === 19 ? 'published' : 'draft', content: { ...revision.content, title: '分页样例' + (i + 1) },
      })));
      await owner.reload();
      await visible(button(owner, '下一页'));
      assert.equal(await owner.locator('main li').count(), 20);
      const deep = link(owner, '分页样例16');
      await deep.scrollIntoViewIfNeeded();
      const position = await owner.evaluate(() => window.scrollY);
      await deep.press('Enter');
      await visible(owner.getByLabel('活动标题', { exact: true }));
      assert.equal(await owner.evaluate(() => window.scrollY), 0);
      await link(owner, '返回我的管理活动').click();
      await visible(deep);
      assert.ok(await deep.evaluate(node => node === document.activeElement));
      assert.ok(Math.abs(await owner.evaluate(() => window.scrollY) - position) < 2);
      await button(owner, '下一页').click();
      await visible(link(owner, '分页样例20'));
      assert.equal(await owner.locator('main li').count(), 1);
      const slow = await holdResponse(
        owner,
        (url) =>
          url.pathname.endsWith('/organizer/activities') && url.searchParams.get('page') === '1',
      );
      await button(owner, '上一页').click();
      try {
        await slow.received;
        await visible(owner.locator('.managed-list[inert]'));
        await owner.goBack();
        await visible(link(owner, '分页样例20'));
      } finally {
        await slow.release();
      }
      await settleRender(owner);
      assert.equal(await owner.locator('main li').count(), 1);
      for (const entry of ['分页样例20', '异常登记', '报名名单']) {
        await link(owner, entry).click();
        await visible(link(owner, '返回我的管理活动'));
        await owner.goBack();
        await visible(link(owner, '分页样例20'));
        assert.ok(await link(owner, entry).evaluate(node => node === document.activeElement));
        await link(owner, entry).click();
        await link(owner, '返回我的管理活动').click();
        await visible(link(owner, '分页样例20'));
        assert.ok(await link(owner, entry).evaluate(node => node === document.activeElement));
        assert.equal(new URL(owner.url()).searchParams.get('page'), '2');
      }
      const search = owner.getByRole('searchbox', { name: '搜索管理活动' });
      await search.fill('TEST-20');
      await button(owner, '搜索').click();
      await visible(link(owner, '分页样例20'));
      assert.equal(await owner.locator('.managed-list li').count(), 1);
      assert.deepEqual(await owner.locator('.managed-list .page-actions a').allInnerTexts(), ['报名名单', '异常登记']);
      await link(owner, '报名名单').click();
      await link(owner, '返回我的管理活动').click();
      await visible(link(owner, '分页样例20'));
      assert.equal(await search.inputValue(), 'TEST-20');
      assert.equal(await owner.locator('.managed-list li').count(), 1);
    });

    await t.test('跨页查看最早版本时保留当前草稿输入', async () => {
      const activity = await db.activity.findUniqueOrThrow({
        where: { activity_code: 'TEST-20' },
        include: { revisions: true },
      });
      const original = activity.revisions[0];
      await db.activityRevision.update({
        where: { activity_id_revision: { activity_id: activity.id, revision: 1 } },
        data: { revision_state: 'rejected' },
      });
      await db.activityRevision.createMany({
        data: Array.from({ length: 20 }, (_, i) => ({
          activity_id: activity.id,
          revision: i + 2,
          revision_state: i === 19 ? 'draft' : 'withdrawn',
          created_by: original.created_by,
          content: { ...original.content, title: '历史标题' + (i + 2) },
        })),
      });
      await db.activity.update({ where: { id: activity.id }, data: { working_revision: 21 } });
      await owner.goto(web + '/managed/' + activity.id + '/edit');
      const title = owner.getByLabel('活动标题', { exact: true });
      await title.fill('正在编辑中');
      const history = owner.locator('details.history');
      await history.getByText('版本历史', { exact: true }).click();
      await visible(button(history, '版本 21 · 草稿'));
      await button(history, '下一页').click();
      await button(history, '版本 1 · 已驳回').click();
      await visible(history.getByText(original.content.title, { exact: true }));
      assert.equal(await button(history, '下一页').isDisabled(), true);
      await button(history, '上一页').click();
      await visible(button(history, '版本 21 · 草稿'));
      assert.equal(await title.inputValue(), '正在编辑中');
    });

    await t.test('切换活动清空名单选择，回收成员后移除已显示内容', async () => {
      const second = await db.activity.findUniqueOrThrow({
        where: { activity_code: demoActivities.pending.code },
      });
      const account = await db.account.findUniqueOrThrow({ where: { username: '0000000004' } });
      await db.activityMember.create({
        data: { activity_id: second.id, account_id: account.id, member_role: 'collaborator' },
      });
      await helper.goto(web + '/managed/' + first.id);
      await visible(helper.getByRole('heading', { name: demoActivities.open.title, exact: true }));
      const delayed = await holdResponse(helper, '**/organizer/activities/' + first.id);
      await focusPage(helper);
      try {
        await delayed.received;
        await helper.evaluate((id) => {
          history.pushState(history.state, '', '/managed/' + id);
          window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        }, second.id);
        await visible(helper.getByRole('heading', { name: demoActivities.pending.title, exact: true }));
      } finally {
        await delayed.release();
      }
      await settleRender(helper);
      assert.equal(await helper.locator('.section-heading h1').innerText(), demoActivities.pending.title);
      await helper.goto(web + '/managed/' + first.id + '/roster');
      await helper.getByLabel('选择本页').check();
      await link(helper, '返回我的管理活动').click();
      await link(helper, demoActivities.pending.title).click();
      await link(helper.getByRole('navigation', { name: '活动工作区' }), '报名管理').click();
      await helper.getByLabel('批量办理').waitFor({state:'detached'});
      await visible(helper.getByText('离开上次名单时已清空选择'));
      await link(helper, '活动设置').click();
      await link(helper, '编辑与送审').click();
      await visible(helper.getByLabel('活动标题', { exact: true }));
      await db.activityMember.delete({
        where: { activity_id_account_id: { activity_id: second.id, account_id: account.id } },
      });
      const slowMembers = await holdResponse(helper, url => url.pathname.endsWith('/' + second.id + '/members'));
      try {
        await focusPage(helper);
        await slowMembers.received;
        await visible(helper.getByRole('alert'));
        assert.equal(await helper.getByLabel('活动标题', { exact: true }).count(), 0);
      } finally { await slowMembers.release(); }
      await settleRender(helper);
      assert.equal(await helper.getByLabel('活动标题', { exact: true }).count(), 0);
      await student.goto(web + '/managed/' + first.id + '/roster');
      await visible(student.getByText('当前账号无活动管理权限'));
      await student.goto(admin);
      await visible(student.getByText('当前账号无后台权限'));
      await teacher.goto(web + '/mine/feedback');
      await visible(teacher.getByText('当前账号无学生个人页面权限'));
    });

    await t.test('名单勾选与行底色一致，翻页保留并随筛选清空', async t => {
      await owner.setViewportSize({ width: 1440, height: 900 });
      await owner.goto(web + '/managed/' + first.id + '/roster');
      const writes = requestsMatching(t, owner, r => r.url().includes('/api/v1/') && r.method() !== 'GET');
      await owner.getByLabel('选择本页').check();
      await visible(owner.getByText('已选 20 人', { exact: true }));
      assert.ok(await button(owner, '录取所选').isDisabled());
      const balances = owner.getByLabel('所选报名项余量');
      await visible(balances.getByText('录取名额不足'));
      assert.match(await balances.innerText(), /已选 20 人 · 录取余 \d+ 人 · 候补余 \d+ 人/);
      assert.ok(await button(owner, '不录取所选').isEnabled());
      await owner.getByLabel('选择本页').uncheck();
      await owner.getByLabel('选择名单测试1', { exact: true }).check();
      await owner.getByLabel('选择名单测试2', { exact: true }).check();
      assert.equal(await owner.locator('tbody tr.selected').count(), 2);
      assert.equal(await owner.locator('tbody tr').count(), 20);
      await visible(owner.getByText('已选 2 人', { exact: true }));
      await visible(owner.getByText('本页 20 人，共 24 人'));
      await button(owner, '下一页').click();
      await visible(owner.getByText('本页 4 人，共 24 人'));
      await button(owner, '上一页').click();
      await visible(owner.getByLabel('选择名单测试1', { exact: true }));
      assert.equal(await owner.locator('tbody tr.selected input:checked').count(), 2);
      await button(owner, '查看名单测试2').click();
      await visible(owner.getByRole('heading', { name: '名单测试2的报名记录' }));
      assert.ok(await owner.getByRole('heading', { name: '名单测试2的报名记录' }).evaluate(el => el === document.activeElement));
      await button(owner, '收起记录').click();
      assert.ok(await button(owner, '查看名单测试2').evaluate(el => el === document.activeElement));
      for (const label of ['录取所选', '所选设为候补'])
        assert.ok(await button(owner, label).isEnabled());
      assert.ok(await button(owner, '导出名单').isEnabled());
      await button(owner, '已录取 18').click();
      await owner.getByLabel('批量办理').waitFor({state: 'detached'});
      assert.equal(await owner.locator('tbody tr.selected').count(), 0);
      assert.deepEqual(writes.map(r => r.method()), []);
    });

    async function selectAcrossPages() {
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await owner.getByLabel('选择名单测试1', { exact: true }).check();
      await button(owner, '下一页').click();
      await owner.getByLabel('选择名单测试47', { exact: true }).check();
    }

    await t.test('报名名单跨页勾选后导出所选名单', async () => {
      await selectAcrossPages();
      await visible(owner.getByText('已选 2 人', { exact: true }));
      const download = owner.waitForEvent('download');
      await pickOption(owner, '导出范围', '所选人员');
      await button(owner, '导出名单').click();
      await visible(button(owner, '下载名单文件'));
      await button(owner, '下载名单文件').click();
      assert.match((await download).suggestedFilename(), /报名名单/);
      await pickOption(owner, '导出范围', '当前筛选全部');
      await button(owner, '导出名单').click();
      await visible(button(owner, '下载名单文件'));
      await button(owner, '已录取 18').click();
      await owner.getByLabel('批量办理').waitFor({state: 'detached'});
      assert.equal(await button(owner, '下载名单文件').count(), 0);
      await owner.getByLabel('选择名单测试10', { exact: true }).check();
      await pickOption(owner, '导出范围', '所选人员');
      await button(owner, '导出名单').click();
      await visible(button(owner, '下载名单文件'));
      await owner.getByLabel('选择名单测试10', { exact: true }).uncheck();
      await owner.getByLabel('批量办理').waitFor({state: 'detached'});
      assert.equal(await button(owner, '下载名单文件').count(), 0);
      await fits(owner);
    });

    await t.test('报名名单带入跨页所选人员，异常登记逐人绑定材料、更正和撤回', async () => {
      await selectAcrossPages();
      await button(owner, '为所选学生登记异常').click();
      await owner.waitForURL(url => url.pathname === '/managed/' + first.id + '/incidents');
      await visible(owner.getByRole('heading', {name: '登记异常', exact: true}));
      await visible(owner.getByText('已选 2 人'));
      assert.equal(await owner.locator('input[type=file]').count(), 2);
      await chooseDate(owner, '记录日期（必填）', new Date(Date.now() - 86400000).toISOString().slice(0,10));
      await pickOption(owner, '异常类型', '其他');
      const facts = '合成活动记录：筹备材料需核对';
      await owner.getByLabel('情况说明').fill(facts);
      for (const i of [1, 47]) {
        const name = 'proof-' + i + '.png';
        await owner.getByLabel(new RegExp('名单测试' + i + ' · .*的材料')).setInputFiles({
          name, mimeType: 'image/png', buffer: PNG.sync.write(new PNG({ width: i, height: 1 })),
        });
        await visible(button(owner, '下载 ' + name));
      }
      await button(owner, '提交登记').click();
      await visible(owner.getByText('已登记 2 条，待后台审核'));
      const records = await db.incident.findMany({
        where: { activity_id: first.id, facts }, orderBy: { student: { student_no: 'asc' } },
        select: { student: { select: { student_no: true } }, evidence_files: { select: { name: true } } },
      });
      assert.deepEqual(records.map(r => [r.student.student_no, r.evidence_files.map(f => f.name)]),
        [['0000001000', ['proof-1.png']], ['0000001046', ['proof-47.png']]]);
      const record = owner.locator('.incident-rows li').filter({hasText:'名单测试47'});
      await button(record, '更正或撤回').click();
      await owner.getByLabel('情况说明').fill('筹备材料签收单缺页');
      await button(owner, '保存修改').click();
      await visible(record.getByText('筹备材料签收单缺页'));
      await button(record, '更正或撤回').click();
      await button(owner, '撤回登记').click();
      await button(owner, '确认撤回登记').click();
      await visible(record.getByText('已撤回'));

      await link(owner, '报名管理').click();
      await owner.getByLabel('选择名单测试47', {exact:true}).check();
      await button(owner, '通知所选学生').click();
      await visible(owner.getByText('核对从报名名单带入的学生'));
      await owner.getByLabel('通知标题').fill('物资核对');
      await owner.getByLabel('通知正文').fill('请本人核对材料');
      await button(owner, '发布').click();
      await button(owner, '为本次指定接收人登记异常').click();
      await visible(owner.getByText('核对本次指定接收人'));
      await visible(owner.getByLabel(/名单测试47.*的材料/));
      assert.equal(await owner.locator('input[type=file]').count(), 1);
      assert.equal(await owner.getByLabel('情况说明').inputValue(), '');
    });

    await t.test('跨页决定逐行定位旧版本并保留其余选择', async () => {
      await selectAcrossPages();
      await db.registration.update({ where: { id: registrations[0].id }, data: { version: { increment: 1 } } });
      async function submitWhileTurningPage(direction, visibleName, selectAdditional = false) {
        const held = await holdResponse(owner, '**/registration-decisions?*');
        await button(owner, '所选设为候补').click();
        try {
          await held.received;
          await button(owner, direction).click();
          const visibleRow = owner.getByLabel('选择' + visibleName, { exact: true });
          await visible(visibleRow);
          if (selectAdditional) {
            await visibleRow.check();
            await owner.getByLabel('所选人员的处理说明（选填）').fill('下一批说明');
          }
        } finally {
          await held.release();
        }
      }
      await submitWhileTurningPage('上一页', '名单测试1');
      await visible(owner.getByLabel('冲突记录').getByText(/名单测试1/));
      await visible(owner.getByText('已选 2 人', { exact: true }));
      assert.match(await owner.getByLabel('所选报名项余量').innerText(), /已选 2 人 · 录取余/);
      await button(owner, '刷新名单复核').click();
      await button(owner, '移出选择').click();
      await submitWhileTurningPage('下一页', '名单测试48', true);
      await visible(owner.getByText('已将1 人设为候补', { exact: true }));
      await visible(owner.getByText('已选 1 人', { exact: true }));
      assert.ok(await owner.getByLabel('选择名单测试48', { exact: true }).isChecked());
      assert.equal(await owner.getByLabel('所选人员的处理说明（选填）').inputValue(), '下一批说明');
    });

    await t.test('批量和个人说明分别投递，已录取人员仍可导出', async () => {
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await owner.getByLabel('选择名单测试2', { exact: true }).check();
      await owner.getByLabel('所选人员的处理说明（选填）').fill('只给所选人员的说明');
      await button(owner, '查看名单测试2').click();
      await owner.getByLabel('给名单测试2的处理说明（选填）').fill('只给原详情的说明');
      await button(owner, '查看名单测试5').click();
      assert.equal(await owner.getByLabel('给名单测试5的处理说明（选填）').inputValue(), '');
      await button(owner, '不录取此人').click();
      await visible(owner.getByText('名单测试5已标为未录取'));
      const record = await db.registration.findUniqueOrThrow({ where: { id: registrations[4].id } });
      assert.equal(record.decision_reason, null);
      await api.get(NoticeWorker).drain();
      const result = await db.notice.findFirstOrThrow({ where: { notice_kind: 'result', activity_id: first.id,
        receipts: { some: { student_id: record.student_id } } } });
      assert.doesNotMatch(result.body, /只给/);
      assert.equal(await owner.getByLabel('所选人员的处理说明（选填）').inputValue(), '只给所选人员的说明');
      await button(owner, '已录取 18').click();
      await owner.getByLabel('选择名单测试10', { exact: true }).check();
      for (const action of ['录取所选', '所选设为候补', '不录取所选']) assert.equal(await button(owner, action).count(), 0);
      await visible(owner.getByText('所选状态无法统一办理，请调整选择或导出名单'));
      assert.ok(await button(owner, '导出名单').isEnabled());
    });

    await t.test('已打开的报名名单在成员被移出后拒绝旧窗口决定', async () => {
      await helper.goto(web + '/managed/' + first.id + '/roster');
      await helper.getByLabel('选择名单测试1', { exact: true }).check();
      const account = await db.account.findUniqueOrThrow({ where: { username: '0000000004' } });
      const key = { activity_id: first.id, account_id: account.id };
      const member = await db.activityMember.delete({ where: { activity_id_account_id: key } });
      try {
        const response = helper.waitForResponse(r => r.url().includes('/registration-decisions') && r.request().method() === 'POST');
        await button(helper, '不录取所选').click();
        assert.equal((await response).status(), 404);
        await visible(helper.getByRole('alert'));
        assert.equal(await helper.getByLabel('选择名单测试1', { exact: true }).count(), 0);
      } finally {
        await db.activityMember.create({ data: member });
      }
    });

    await t.test('活动发现保留搜索、校区、服务日期和报名阶段', async () => {
      const rev = first.revisions[0], date = firstDate;
      await student.setViewportSize({ width: 390, height: 844 });
      await student.goto(web);
      await student.getByLabel('查找活动').fill(rev.content.title);
      await button(student, '搜索').click();
      await button(student, '筛选').click();
      await student.getByLabel('校区', { exact: true }).fill(rev.content.campus);
      await student.getByLabel('校区', { exact: true }).press('Tab');
      await pickOption(student, '报名阶段', '报名中');
      await student.getByLabel('服务日期', { exact: true }).fill(date);
      const card = student.locator('.activity-list li').filter({ hasText: rev.content.title });
      await visible(card.getByText('报名截止', { exact: false }));
      assert.match(await card.locator('.meta-line').innerText(), /\d{2}:\d{2}–\d{2}:\d{2}/);
      await link(student, rev.content.title).click();
      await link(student, '返回活动列表').click();
      await visible(link(student, rev.content.title));
      assert.ok(await link(student, rev.content.title).evaluate(node => node === document.activeElement));
      const query = new URL(student.url()).searchParams;
      assert.equal(query.get('date'), date);
      assert.equal(query.get('q'), rev.content.title);
      assert.equal(query.get('campus'), rev.content.campus);
      assert.equal(query.get('phase'), 'open');
      await student.setViewportSize({ width: 1440, height: 900 });
      await button(student, '上个月').click();
      await button(student, '下个月').click();
      assert.equal(await button(student, '筛选 ' + date).getAttribute('aria-pressed'), 'true');
      await button(student, '全部日期').click();
      await student.waitForURL((u) => !u.searchParams.has('date'));
      await visible(link(student, rev.content.title));
      await fits(student);
    });

    await t.test('撤回或驳回后工作区和表单回到获批版本，原内容可再次选用', async (t) => {
      await owner.goto(web + '/managed/' + first.id + '/edit');
      const title = owner.getByLabel('活动标题', { exact: true });
      await title.fill('准备撤回的标题');
      await button(owner, '保存草稿').click();
      await visible(owner.getByRole('heading', { name: '准备撤回的标题', exact: true }));
      await button(owner, '提交审核').click();
      await owner.getByLabel('撤回原因').fill('调整后重送');
      const withdrawals = requestsMatching(t, owner, req => req.method() === 'POST' && req.url().endsWith('/withdraw'));
      const dialog = owner.getByRole('dialog', { name: '撤回送审' });
      await button(owner, '撤回送审').click();
      await visible(dialog.getByText(/准备撤回的标题/));
      await button(dialog, '取消').click();
      assert.equal(await owner.getByLabel('撤回原因').inputValue(), '调整后重送');
      assert.equal(withdrawals.length, 0);
      await button(owner, '撤回送审').click();
      await button(dialog, '确认撤回').click();
      await visible(owner.getByRole('heading', { name: demoActivities.open.title, exact: true }));
      assert.equal(withdrawals.length, 1);
      assert.equal(await title.inputValue(), demoActivities.open.title);
      await owner.getByRole('button', { name: /使用版本 .* 的内容重新编辑/ }).click();
      assert.equal(await title.inputValue(), '准备撤回的标题');
      assert.equal(await button(owner, '提交审核').count(), 0);
      await button(owner, '保存草稿').click();
      await button(owner, '提交审核').click();
      await visible(button(owner, '撤回送审'));
      await teacher.setViewportSize({ width: 1440, height: 900 });
      const reads = { queue: 0, detail: 0, managed: 0 };
      const countReads = req => {
        if (req.method() !== 'GET') return;
        const path = new URL(req.url()).pathname;
        if (path === '/api/v1/admin/activity-reviews/summaries') reads.queue++;
        else if (path.startsWith('/api/v1/admin/activity-reviews/')) reads.detail++;
        else if (path.startsWith('/api/v1/organizer/activities/')) reads.managed++;
      };
      teacher.on('request', countReads);
      t.after(() => teacher.off('request', countReads));
      await teacher.goto(admin + '/reviews');
      const revised = teacher.getByRole('link', { name: /准备撤回的标题/ });
      await revised.click();
      await visible(teacher.getByRole('heading', { name: /准备撤回的标题 · 送审版本/ }));
      const other = demoActivities.pending.title;
      await teacher.getByRole('link', { name: new RegExp(other + ' · 版本') }).click();
      await visible(teacher.getByRole('heading', { name: new RegExp(other + ' · 送审版本') }));
      assert.deepEqual(reads, { queue: 1, detail: 2, managed: 0 });
      await link(teacher, '返回审核队列').click();
      await visible(revised);
      assert.equal(reads.queue, 2);
      await revised.click();
      await teacher.getByLabel('审核意见（驳回必填）').fill('沿用原安排');
      await button(teacher, '驳回').click();
      await visible(teacher.getByText('已驳回', { exact: true }).first());
      await focusPage(owner);
      await visible(owner.getByText(/处理意见.*沿用原安排/));
      assert.equal(await title.inputValue(), demoActivities.open.title);
    });

    await t.test('学生申请、负责人单人录取，学生查看结果与入群方式', async t => {
      await student.goto(web);
      await link(student, demoActivities.open.title).click();
      const instructions = '录取后向负责人领取群号';
      assert.equal(await student.getByText(instructions, { exact: true }).count(), 0);
      assert.equal(await student.getByLabel('申请说明').count(), 0);
      await button(student, '申请报名').click();
      await visible(button(student, '已提交，待审核'));

      await link(student.locator('.activity-detail'), '我的参与').click();
      await student.waitForURL(url => url.pathname === '/registrations');
      assert.equal(new URL(student.url()).searchParams.get('activity_id'), first.id);
      await visible(student.getByRole('heading', { name: '我的参与' }));
      await visible(student.getByText('等待审核结果', { exact: true }));
      const record = await holdResponse(student, url => url.pathname.endsWith('/me/registrations') && url.searchParams.has('id'));
      await student.getByRole('link', { name: /整项活动.*办理与进度/ }).click();
      try {
        await record.received;
        await visible(student.locator('.summary-list[inert]').getByText(demoActivities.open.title));
        assert.equal(await button(student, '撤回报名').count(), 0);
      } finally { await record.release(); }
      await visible(button(student.locator('.summary-list'), '撤回报名'));
      assert.equal(await student.getByRole('group', { name: '申请记录类型' }).count(), 0);
      const original = new URL(student.url()).pathname.split('/').at(-1);
      await button(student, '撤回报名').click();
      const withdrawDialog = student.getByRole('dialog', { name: '撤回报名' });
      await visible(withdrawDialog.getByText(demoActivities.open.title, { exact: false }));
      await student.keyboard.press('Escape');
      await withdrawDialog.waitFor({ state: 'hidden' });
      assert.equal((await db.registration.findUniqueOrThrow({ where: { id: original } })).status, 'submitted');
      await button(student, '撤回报名').click();
      const afterWithdrawal = await holdResponse(student, url =>
        url.pathname.endsWith('/me/registrations') && url.searchParams.get('id') === original, { status: 503 });
      const withdrawalWrites = requestsMatching(t, student, req =>
        req.method() === 'POST' && req.url().endsWith('/' + original + '/withdraw'));
      try {
        await button(withdrawDialog, '确认撤回').click();
        await afterWithdrawal.received;
        await visible(student.getByText('已撤回报名', { exact: true }));
        assert.equal(await student.getByRole('heading', { name: '恢复申请' }).count(), 0);
        assert.equal(await button(student, '撤回报名').count(), 0);
      } finally { await afterWithdrawal.release(); }
      await button(student, '重新读取').click();
      await visible(link(student, '重新报名'));
      assert.equal(withdrawalWrites.length, 1);
      await link(student, '重新报名').click();
      assert.equal(new URL(student.url()).searchParams.get('reapply'), original);
      await button(student, '重新申请报名').click();
      await visible(button(student, '已提交，待审核'));

      await owner.goto(web + '/managed');
      await link(owner, demoActivities.open.title).click();
      await link(owner.getByRole('navigation', { name: '活动工作区' }), '报名管理').click();
      await owner.getByLabel('姓名或学号').fill('0000000001');
      await button(owner, '查看体验学生').click();
      await button(owner, '录取此人').click();
      await visible(owner.getByText('已录取体验学生', { exact: true }));

      await student.goto(web);
      await link(student, '我的参与').click();
      const participation = student.getByRole('article').filter({ hasText: demoActivities.open.title });
      await button(participation, '查看参与').click();
      await visible(student.getByText('已录取', { exact: true }));
      await link(student, '查看活动详情').click();
      await visible(student.getByText(instructions, { exact: true }));
      await link(student, '返回我的参与').click();
      await student.waitForFunction(id => document.activeElement?.id === 'activity-' + id, first.id);
      await visible(student.getByRole('heading', { name: '我的参与' }));
      await visible(student.locator('.summary-list').getByText('已录取'));
      const row = await db.registration.findFirstOrThrow({
        where: { activity_id: first.id, student: { student_no: '0000000001' } },
      });
      assert.equal(row.id, original);
      assert.equal(row.status, 'accepted');
      assert.equal(
        await db.notificationEvent.count({ where: { resource_id: row.id, event_type: 'registration_decided' } }),
        1,
      );
    });

    await t.test('学生和负责人办理退出与恢复，保留原报名', async t => {
      await student.getByRole('link', { name: /整项活动.*办理与进度/ }).click();
      const detail = student.url();
      await student.getByLabel('申请原因').fill('时间冲突');
      const refreshed = student.waitForResponse(r => r.url().includes('/me/exit-requests?'));
      await focusPage(student);
      await refreshed;
      assert.equal(await student.getByLabel('申请原因').inputValue(), '时间冲突');
      // 焦点刷新先读回旧报名和空申请队列，才放行真实写入。
      const intercepted = Promise.withResolvers(), release = Promise.withResolvers();
      await student.route('**/api/v1/me/exit-requests', async route => {
        intercepted.resolve();
        await release.promise;
        await route.continue();
      }, { times: 1 });
      await button(student, '申请退出整项活动').click();
      try {
        await intercepted.promise;
        const reread = student.waitForResponse(r => r.url().includes('/me/exit-requests?'));
        await focusPage(student);
        await reread;
        await visible(student.getByText('暂无退出申请记录', { exact: true }));
      } finally {
        release.resolve();
      }
      await visible(button(student, '撤回退出申请'));
      await visible(student.getByText('退出申请已提交', { exact: true }));
      const action = button(student, '撤回退出申请');
      const withdrawDialog = student.getByRole('dialog', { name: '撤回退出申请' });
      await action.click();
      await button(withdrawDialog, '取消').click();
      await action.click();
      await button(withdrawDialog, '确认撤回').click();
      await visible(student.getByText('退出申请已撤回', { exact: true }));
      await student.getByLabel('申请原因').fill('调整后仍无法参加');
      await button(student, '申请退出整项活动').click();
      await visible(action);
      await owner.setViewportSize({ width: 1440, height: 900 });
      const queueReads = requestsMatching(t, owner, req =>
        req.method() === 'GET' && new URL(req.url()).pathname.endsWith('/exit-requests'));
      await link(owner, '退出与恢复').click();
      const entry = owner.getByRole('link', { name: /^处理申请 · 体验学生/ });
      await entry.click();
      await visible(button(owner, '批准退出'));
      await visible(entry);
      assert.deepEqual(queueReads.map(req => new URL(req.url()).searchParams.has('request_id') ? 'detail' : 'list'),
        ['list', 'detail']);
      const exitUrl = owner.url();
      await owner.reload();
      await visible(button(owner, '批准退出'));
      assert.equal(owner.url(), exitUrl);
      await owner.setViewportSize({ width: 390, height: 844 });
      assert.ok(await entry.isHidden());
      await fits(owner);
      await button(owner, '批准退出').click();
      await visible(owner.getByText('退出申请已批准', { exact: true }));
      await student.reload();
      await visible(student.locator('.summary-list').getByText('已退出'));
      await student.getByLabel('申请原因').fill('时间已协调');
      const registrationRead = await holdResponse(student, url =>
        url.pathname.endsWith('/me/registrations') && url.searchParams.has('id'));
      try {
        await button(student, '申请恢复报名').click();
        await registrationRead.received;
        await visible(student.getByText('恢复申请已提交', { exact: true }));
        assert.ok(await button(student, '申请恢复报名').isDisabled());
        assert.equal(await button(student, '撤回恢复申请').count(), 0);
      } finally { await registrationRead.release(); }
      await visible(button(student, '撤回恢复申请'));
      assert.equal(await button(student, '申请恢复报名').count(), 0);
      await button(student, '撤回恢复申请').click();
      const restoreDialog = student.getByRole('dialog', { name: '撤回恢复申请' });
      await visible(restoreDialog.getByText(/撤回后无法再申请/));
      await button(restoreDialog, '取消').click();
      await link(owner, '返回申请列表').click();
      await link(owner, '恢复申请').click();
      await pickOption(owner, '申请状态', '全部状态');
      await entry.click();
      await visible(button(owner, '批准恢复'));
      const restorationUrl = owner.url();
      await link(owner, '返回申请列表').click();
      assert.equal(new URL(owner.url()).searchParams.get('kind'), 'restoration');
      assert.equal(new URL(owner.url()).searchParams.get('status'), 'all');
      // 无类型的旧链接须先定位详情，再用正确队列校正深分页。
      const heldLookup = await holdResponse(owner, '**/exit-requests?*request_id=*');
      const wrongListReads = requestsMatching(t, owner, req => {
        const url = new URL(req.url());
        return url.pathname.endsWith('/exit-requests') && !url.searchParams.has('request_id');
      });
      try {
        await owner.goto(restorationUrl.split('?')[0] + '?request_page=2');
        await heldLookup.received;
        await settleRender(owner);
        assert.deepEqual(wrongListReads.map(r => r.url()), []);
      } finally { await heldLookup.release(); }
      await visible(button(owner, '批准恢复'));
      await owner.waitForURL(url => url.searchParams.get('request_page') === '1' && url.searchParams.get('kind') === 'restoration');
      await button(owner, '批准恢复').click();
      await visible(owner.getByText('恢复申请已批准', { exact: true }));
      await student.reload();
      await visible(student.locator('.summary-list').getByText('已录取'));
      assert.equal(student.url(), detail);
      await helper.goto(detail);
      await visible(helper.getByText('未找到该报名记录'));
    });

    await t.test('上一条申请的复核完成不会解除当前申请的版本冲突', async () => {
      const accepted = registrations.slice(9, 11);
      assert.equal(await db.registration.count({ where: { id: { in: accepted.map(r => r.id) }, status: 'accepted' } }), 2);
      const [a, b] = await db.$transaction(accepted.map(({ id }) =>
        db.exitRequest.create({ data: { registration_id: id, reason: '期末课程调整' } })));
      const base = web + '/managed/' + first.id + '/requests';
      const withdrawElsewhere = row => db.exitRequest.update({ where: { id: row.id }, data: { version: { increment: 1 }, status: 'withdrawn' } });
      await owner.setViewportSize({ width: 1440, height: 900 });
      await owner.goto(base + '?kind=exit');
      await owner.getByRole('link', { name: /^处理申请 · 名单测试11 / }).click();
      await owner.getByRole('link', { name: /^处理申请 · 名单测试10 / }).click();
      await visible(button(owner, '批准退出'));
      await withdrawElsewhere(a);
      await button(owner, '批准退出').click();
      await visible(button(owner, '刷新复核'));
      const held = await holdResponse(owner, '**/exit-requests?*page_size=*');
      try {
        await button(owner, '刷新复核').click();
        await held.received;
        await owner.goBack();
        await visible(owner.getByRole('heading', { name: '名单测试11的退出申请' }));
        await withdrawElsewhere(b);
        await button(owner, '批准退出').click();
        await visible(button(owner, '刷新复核'));
      } finally {
        await held.release();
      }
      await settleRender(owner);
      assert.ok(await button(owner, '刷新复核').isVisible());
      assert.ok(await button(owner, '批准退出').isDisabled());
    });

    await t.test('同一条异常登记在活动、个人和后台同步，审核与撤销更新个人违规记录', async () => {
      await owner.setViewportSize({ width: 1440, height: 900 });
      await owner.goto(web + '/managed');
      await link(owner, demoActivities.open.title).click();
      await link(owner, '通知与现场').click();
      await link(owner.getByRole('navigation', { name: '活动工作区' }), '异常登记').click();
      await button(owner, '登记异常').click();
      await chooseDate(owner, '记录日期（必填）', new Date(Date.now() - 86400000).toISOString().slice(0, 10));
      await owner.getByRole('checkbox', { name: /0000000001/ }).check();
      await pickOption(owner, '异常类型', '其他');
      const facts = '活动筹备时物资交接清单缺页，已向经办人核对';
      await owner.getByLabel('情况说明').fill(facts);
      await fits(owner);
      const endpoint = '/api/v1/organizer/activities/' + first.id + '/incidents';
      const lost = await loseWriteResponse(owner, endpoint, 201, () => button(owner, '提交登记').click());
      const id = (await lost.response.json()).data[0].id;
      const key = lost.request.headers()['idempotency-key'];
      await visible(owner.getByRole('alert'));
      const done = owner.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(endpoint));
      await button(owner, '提交登记').click();
      const replay = await done;
      assert.equal(replay.request().headers()['idempotency-key'], key);
      assert.equal((await replay.json()).data[0].id, id);
      const row = page => page.locator('.incident-rows li').filter({ hasText: id });
      await visible(row(owner).getByText('待审核', { exact: true }));
      await capture(owner, 'incident-register');
      // Manual reports from before typed registration have no stored kind.
      await db.incident.update({where: {id}, data: {kind: null}});
      await owner.reload();
      await button(row(owner), '更正或撤回').click();
      await owner.getByLabel('情况说明').fill(facts + '。');
      await button(owner, '保存修改').click();
      await visible(row(owner).getByText('其他', {exact:true}));
      await button(row(owner), '更正或撤回').click();
      await owner.getByLabel('情况说明').fill('待提交的内部说明');
      await owner.route('**' + endpoint + '/' + id, route => route.fulfill({
        status: 403, contentType: 'application/json', body: JSON.stringify({code:'forbidden', message:'权限已变化'}),
      }), {times:1});
      const membership = await holdResponse(owner, '**/organizer/activities/*/members');
      try {
        await button(owner, '保存修改').click();
        await membership.received;
        await visible(owner.getByText('异常登记访问权限已变化。'));
        assert.equal(await owner.locator('.incident-rows, .attendance-form').count(), 0);
      } finally {
        await membership.release();
      }
      await button(owner, '重新读取').click();
      await visible(row(owner).getByText('待审核', {exact:true}));
      const registration = await db.registration.findFirstOrThrow({where: {activity_id: first.id, student: {student_no:'0000000001'}}});
      await student.goto(web + '/registrations/' + registration.id);
      await visible(row(student).getByText('待审核', { exact: true }));
      await visible(row(student).getByText(demoActivities.open.title, { exact: true }));
      await visible(row(student).getByText('活动编号 ' + first.activity_code));
      assert.equal(await student.getByText(facts).count(), 0);
      await student.goto(web + '/mine/feedback');
      const violations = student.locator('.incident-list').filter({has: student.getByRole('heading',{name:'个人违规记录'})});
      await visible(violations.getByText('暂无个人违规记录'));
      await teacher.goto(admin + '/manage/incidents?status=pending');
      const pendingIncidents = await db.incident.count({ where: { status: 'pending' } });
      await visible(link(teacher, '异常审核 待审 ' + pendingIncidents + ' 项'));
      await button(row(teacher), '审核异常').click();
      await teacher.getByLabel('异常处理原因').fill('核对签到记录');
      await button(row(teacher), '认定违规').click();
      await visible(teacher.getByRole('status').filter({hasText:'已认定违规'}));
      await visible(link(teacher, '异常审核 待审 ' + (pendingIncidents - 1) + ' 项'));
      await student.reload();
      await visible(violations.getByText('记录编号 ' + id));
      const incident = await db.incident.findUniqueOrThrow({where: {id}});
      const fillers = await db.incident.createManyAndReturn({data: Array.from({length: 15}, () => ({
        activity_id: incident.activity_id, student_id: incident.student_id, service_date: incident.service_date,
        facts: '分页验收', status: 'confirmed', source_type: 'manual', submitted_by: incident.submitted_by,
      })), select: {id: true}});
      await student.reload();
      await button(violations, '下一页').click();
      await visible(violations.getByText('记录编号 ' + id));
      await teacher.goto(admin + '/manage/incidents?incident_id=' + id);
      await button(row(teacher), '处理撤销').click();
      await teacher.getByLabel('撤销原因').fill('复查后更正');
      await button(teacher, '确认撤销异常').click();
      await visible(row(teacher).getByText('已撤销', {exact:true}));
      await focusPage(student);
      await visible(violations.getByText('记录编号 ' + fillers[0].id));
      assert.equal(await violations.getByText('记录编号 ' + id).count(), 0);
      await db.incident.deleteMany({where: {id: {in: fillers.map(record => record.id)}}});
      await student.reload();
      await visible(row(student).getByText('已撤销', {exact:true}));
      await visible(violations.getByText('暂无个人违规记录'));
    });
  });
});
