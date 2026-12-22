import test from 'node:test';
import { PNG } from 'pngjs';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { createScheduleDataset, createScheduleDemo } from './timeline-fixture.mjs';

import { withPages, lostTeamMessage, link, button, accountSecurity, visible, openOptions, chooseDate, pickOption, holdResponse, settleRender, capture, fits } from './page-environment.mjs';

// Firefox 分别换算边界和尺寸时，相同位置可能相差十万分之几 CSS 像素。
const layoutPrecision = 0.001;

test('三端页面、真实发布与报名录取流程', { timeout: 10 * 60_000 }, async t => {
  await withPages(t, async ({ password, web, admin, api, browser, student, owner, joined, helper, teacher, db, first, firstDate }) => {
    // The cross-page roster below contains 48 active applications before further students apply.
    await db.$executeRaw`UPDATE activity_revision SET content = jsonb_set(content, '{waitlist_capacity}', '30')
      WHERE activity_id = ${first.id}::uuid AND revision = ${first.published_revision}`;
    await t.test('三端首次进入自动定位可见活动，手动选择今天保留空窗口', async () => {
      for (const [page, origin, entry] of [[student, web, '活动日程'], [owner, web, '管理日程'], [teacher, admin, '全院日程']]) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(origin);
        await link(page, entry).click();
        await page.waitForURL(url => url.searchParams.get('date') === firstDate);
        await visible(page.getByRole('button', { name: demoActivities.open.title, exact: true }));
        if (entry === '全院日程') continue;
        await button(page, '今天').click();
        await visible(page.getByText('该窗口和筛选条件下没有活动'));
        const date = new URL(page.url()).searchParams.get('date');
        assert.notEqual(date, firstDate);
        await page.reload();
        await button(page, '查看 ' + firstDate + ' 的活动').click();
        await page.waitForURL(url => url.searchParams.get('date') === firstDate);
      }
    });
    await t.test('慢响应下保留报名名单和活动摘要，过期查询不覆盖最新筛选', async () => {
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
      await student.evaluate(() => window.dispatchEvent(new Event('focus')));
      assert.equal(new URL((await refresh).url()).searchParams.get('q'), title);
      assert.equal(await query.inputValue(), '尚未提交的搜索词');

      const detailPath = '/api/v1/activities/' + first.id;
      const details = await holdResponse(student, url => url.pathname === detailPath);
      let detailReads = 0;
      const countDetail = req => { if (new URL(req.url()).pathname === detailPath) detailReads++; };
      student.on('request', countDetail);
      await link(student, title).click();
      try {
        await details.received;
        await visible(student.getByRole('heading', { name: title }));
        await visible(student.getByText('正在读取报名信息…'));
        assert.equal(await student.locator('form.signup').count(), 0);
        const focusChecked = student.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/me');
        await student.evaluate(() => window.dispatchEvent(new Event('focus')));
        await focusChecked;
        assert.equal(detailReads, 1, '导航在途时聚焦复用同页读取');
        const rechecked = student.waitForResponse(r => new URL(r.url()).pathname === detailPath);
        await student.evaluate(() => {
          window.dispatchEvent(new Event('blur'));
          window.dispatchEvent(new Event('focus'));
        });
        await rechecked;
        assert.equal(detailReads, 2, '离开页面再返回时重新核对身份与名额');
      } finally {
        student.off('request', countDetail);
        await details.release();
      }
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
    const demo = await createScheduleDemo(db);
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
        for (const name of ['我的报名', '通知', '我的']) {
          await link(student, name).click();
          await visible(student.getByRole('heading', { name, exact: true }));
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
            assert.ok(box && entry && entry.y + layoutPrecision >= box.y + box.height);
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
        await teacher.goto(admin);
        await visible(teacher.getByText('待审 1 项'));
        if (await button(teacher, '展开导航').isVisible())
          await button(teacher, '展开导航').click();
        const nav = teacher.getByRole('navigation', { name: '后台导航' });
        const inboxTitleSize = await teacher.getByRole('heading', { level: 1, name: '待办' })
          .evaluate((el) => getComputedStyle(el).fontSize);
        for (const section of [
          '错账修复',
          '异常审核',
          '申诉与更正',
          '账号与角色',
          '通知失败队列',
        ]) {
          await nav.getByRole('link', { name: section, exact: true }).click();
          if (section === '账号与角色') {
            await visible(teacher.getByLabel('学生学号'));
            await fits(teacher);
            continue;
          }
          if (section === '异常审核') {
            const title = teacher.getByRole('heading', { level: 1, name: '异常审核', exact: true });
            assert.equal(await title.evaluate((el) => getComputedStyle(el).fontSize), inboxTitleSize);
          }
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
          await visible(teacher.getByText(empty, { exact: true }));
          await fits(teacher);
        }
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

    await t.test('审核相关列表修正超出范围的页码并保留筛选', async () => {
      for (const [path, pageKey, filter] of [
        ['/hours', 'page', 'status=pending_review'],
        ['/manage/appeals', 'appeal_page', 'appeal_status=pending'],
        ['/manage/corrections', 'group_page', 'group_status=pending_review'],
      ]) {
        await teacher.goto(admin + path + '?' + filter + '&' + pageKey + '=2');
        await teacher.waitForURL(url => url.pathname === path && !url.searchParams.has(pageKey));
        assert.equal(new URL(teacher.url()).searchParams.toString(), filter);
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

    await t.test('时间轴每项活动绘制一条服务日期，当前线取自服务端日期', async () => {
      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(web + '/schedule');
      const ongoing = student.locator('.chart tbody tr').filter({ hasText: '正在进行演示' });
      await visible(ongoing);
      assert.ok((await student.locator('.now-line').count()) > 0);
      assert.equal(await student.getByRole('slider').count(), 0);

      // 同一进行中的活动，负责人只看到接口给出的状态时刻文字。
      const response = joined.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/timeline');
      await joined.goto(web + '/managed-schedule?unit=week&view=chart');
      const { data } = await (await response).json();
      await visible(joined.locator('.chart tbody tr').filter({ hasText: '正在进行演示' }));
      const stateDate = new Date(Date.parse(data.state_evaluated_at) + 8 * 3600000).toISOString().slice(0, 10);
      assert.ok((await joined.locator('.view-caption').innerText()).includes('状态日期 ' + stateDate));
      assert.equal(await joined.locator('.chart .now-line, .chart thead path[fill="#003399"]').count(), 0);
      assert.equal(await joined.getByRole('slider').count(), 0);

      await student.getByLabel('进行中').check();
      await student.waitForURL((u) => u.searchParams.get('ongoing') === '1');
      await button(student, '列表').click();
      assert.equal(await student.locator('.schedule-list li').count(), 1);
      await button(student, '正在进行演示').click();
      await button(student, '时间轴').click();
      await visible(student.getByRole('complementary', { name: '日程详情' }));
      assert.ok(await student.getByLabel('进行中').isChecked());
      await student.keyboard.press('Escape');
      await student.waitForURL((u) => !u.searchParams.has('item'));

      await student.goto(web + '/schedule?date=' + demo.anchor + '&view=chart&unit=week');
      const row = student.locator('.chart tbody tr').filter({ hasText: '校园服务丙' });
      await visible(row);
      const barRect = row.locator('rect[role=button]');
      assert.equal(await barRect.count(), 1);
      const geometry = await barRect.evaluate(bar => ({
        days: Number(bar.getAttribute('width')) / Number(bar.ownerSVGElement.getAttribute('width')) * 7,
        start: Number(bar.getAttribute('x')),
      }));
      const visibleDays = Math.min((Date.parse(demo.anchor) - Date.parse(demo.before)) / 86400000 + 1, (new Date(demo.anchor).getUTCDay() + 6) % 7 + 1);
      assert.ok(Math.abs(geometry.days - visibleDays) < 0.001);
      assert.ok(geometry.start >= 0);
      await barRect.click();
      await visible(student.getByRole('complementary', { name: '日程详情' }));
      await student.keyboard.press('Escape');
      await student.waitForURL(url => !url.searchParams.has('item'));
      assert.ok(await barRect.evaluate(bar => bar === document.activeElement));

      await student.setViewportSize({ width: 390, height: 900 });
      await student.goto(web + '/schedule?date=' + demo.anchor + '&unit=hour&view=chart');
      const bar = student.locator('.chart tr').filter({ hasText: '校园服务丙' }).locator('rect[role=button]');
      await visible(bar);
      assert.ok((await bar.boundingBox()).height >= 44);
      assert.equal(await student.locator('.now-line').count(), 0);
      await bar.focus();
      await student.keyboard.press('Enter');
      await visible(student.locator('.schedule-detail').getByText(demo.before + ' 至 ' + demo.anchor, {exact: true}));
      await student.reload();
      await visible(student.getByRole('heading', { name: '校园服务丙' }));
      await button(student, '返回日程').click();
      await visible(student.locator('.chart rect[aria-pressed=true]'));
      await visible(button(student, '查看活动'));
      await fits(student);
      await button(student, '今天').click();
      assert.equal(
        await student.getByRole('group', { name: '时间刻度' }).getByRole('button', { name: '周', exact: true }).getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(
        new URL(student.url()).searchParams.get('date'),
        new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
      );
    });

    await t.test('公开地点获批后更新，学生确认变更，负责人可刷新回执', async () => {
      await student.goto(web);
      await link(student, demoActivities.open.title).click();
      const location = student.locator('dd').filter({ hasText: '沙河校区 · 活动室' });
      await visible(location);
      assert.equal(await location.innerText(), '沙河校区 · 活动室 A');
      await owner.goto(web + '/managed/' + first.id + '/edit');
      await visible(button(owner, '保存草稿'));
      assert.ok(await button(owner, '保存草稿').isDisabled());
      const oldContent = (await db.activityRevision.findFirstOrThrow({
        where: { activity_id: first.id }, orderBy: { revision:'desc' },
      })).content;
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
      assert.ok(Math.abs((await inbox.boundingBox()).width - readingWidth) < layoutPrecision);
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

    // Persist the roster fixture in this disposable DB. The browser uses the normal API.
    const fixtureStatuses = [
      ...Array(9).fill('submitted'), ...Array(17).fill('accepted'),
      ...Array(6).fill('waitlisted'), 'rejected', 'rejected', 'withdrawn', ...Array(15).fill('submitted'),
    ];
    for (const [index, status] of fixtureStatuses.entries()) {
      const username = String(1000 + index).padStart(10, '0');
      await db.account.create({ data: {
        username, display_name: '名单测试' + (index + 1), password_hash: 'fixture',
        student: { create: { student_no: username, registrations: { create: {
          activity_id: first.id, status, submitted_at: new Date(Date.UTC(2026, 10, 10, index)),
        } } } },
      } });
    }
    await t.test('确认后回读失败只重读，两端末页清空时保留通知和回执筛选', async t => {
      const prefix = '分页核对通知', now = Date.now();
      const studentId = (await db.student.findUniqueOrThrow({ where: { student_no: '0000000001' } })).id;
      const others = await db.student.findMany({ where: { student_no: { startsWith: '0000001' } }, take: 20 });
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
      let writes = 0;
      const count = req => { if (req.url().endsWith('/ack')) writes++; };
      student.on('request', count);
      t.after(() => student.off('request', count));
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
      assert.equal(writes, 1);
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
      assert.equal(writes, 2);
      assert.equal(await db.noticeReceipt.count({ where: { student_id: studentId, read_at: { not: null },
        notice_id: { in: notices.map(n => n.id) } } }), 3, '仅标记点开的两条与此前在收件箱确认的一条');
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
      // 服务端已发布，浏览器丢失首次响应。原表单重试应回到同一条通知。
      let publishedId;
      await owner.route('**/organizer/activities/' + first.id + '/notices', async route => {
        const response = await route.fetch();
        publishedId = (await response.json()).data.id;
        await route.abort('failed');
      }, { times: 1 });
      await button(owner, '发布').click();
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
      const focus = () => owner.evaluate(() => window.dispatchEvent(new Event('focus')));
      const verified = owner.waitForResponse((r) =>
        r.url().endsWith('/organizer/activities/' + first.id),
      );
      await focus();
      await verified;
      assert.equal(await title.inputValue(), '尚未保存的标题');
      // Fail the revalidation request even in engines that keep loopback reachable offline.
      const membership = '**/organizer/activities/' + first.id + '/members';
      await owner.route(membership, (route) => route.abort('internetdisconnected'));
      try {
        await focus();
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
      const membershipKey = {activity_id: first.id, account_id: (await db.account.findUniqueOrThrow({where:{username:'0000000002'}})).id};
      const removed = await db.activityMember.delete({where:{activity_id_account_id:membershipKey}});
      try {
        await focus();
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
      const account = await db.account.findUniqueOrThrow({ where: { username: '0000000002' } });
      const revision = await db.activityRevision.findFirstOrThrow({
        where: { activity_id: first.id },
      });
      await owner.goto(web + '/managed');
      await visible(link(owner, demoActivities.open.title));
      assert.equal(await button(owner, '下一页').count(), 0);
      for (let i = 1; i <= 20; i++) {
        await db.activity.create({
          data: {
            activity_code: 'TEST-' + String(i).padStart(2, '0'),
            status: i === 20 ? 'published' : 'draft',
            published_revision: i === 20 ? 1 : null,
            working_revision: 1,
            members: { create: { account_id: account.id, member_role: 'owner' } },
            revisions: {
              create: {
                revision: 1,
                revision_state: i === 20 ? 'approved' : 'draft',
                created_by: account.id,
                content: { ...revision.content, title: '分页样例' + i },
              },
            },
          },
        });
      }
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
      await link(owner, '报名名单').click();
      await link(owner, '返回我的管理活动').click();
      await visible(link(owner, '分页样例20'));
      assert.equal(await search.inputValue(), 'TEST-20');
      assert.equal(await owner.locator('.managed-list li').count(), 1);
    });

    await t.test('手机和桌面的旧日程链接进入所在周，窗口外活动保留筛选并关闭详情', async () => {
      const { id } = await db.activity.findUniqueOrThrow({ where: { activity_code: 'TL-9001' }, select: { id: true } });
      for (const [width, oldUnit] of [[390, 'day'], [1440, 'hour']]) {
        await student.setViewportSize({ width, height: 900 });
        const query = new URLSearchParams({ unit: oldUnit, view: 'chart', date: demo.anchor, status: 'published', item: id, slot: 'old' });
        await student.goto(web + '/schedule?' + query);
        const detail = student.getByRole('complementary', { name: '日程详情' });
        await visible(detail.getByRole('heading', { name: '校园服务丙' }));
        const url = new URL(student.url());
        assert.equal(url.searchParams.get('item'), id);
        assert.equal(url.searchParams.get('date'), demo.anchor);
        assert.equal(url.searchParams.get('unit'), 'week');
        assert.equal(url.searchParams.has('slot'), false);
        url.searchParams.set('date', '2000-01-01');
        await student.goto(url.href);
        await visible(student.getByText('所选活动已移出当前日期或筛选范围', { exact: true }));
        await student.waitForURL((u) => !u.searchParams.has('slot') && !u.searchParams.has('item'));
        assert.equal(new URL(student.url()).searchParams.get('status'), 'published');
        assert.equal(await student.locator('.schedule-detail').count(), 0);
        await visible(student.getByText('该窗口和筛选条件下没有活动'));
      }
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
      await helper.evaluate(() => window.dispatchEvent(new Event('focus')));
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
        await helper.evaluate(() => window.dispatchEvent(new Event('focus')));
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

    await t.test('名单勾选与行底色一致，翻页保留并随筛选清空', async () => {
      await owner.setViewportSize({ width: 1440, height: 900 });
      await owner.goto(web + '/managed/' + first.id + '/roster');
      const writes = [];
      const collect = (r) => {
        if (r.url().includes('/api/v1/') && r.method() !== 'GET') writes.push(r.method());
      };
      owner.on('request', collect);
      try {
        await owner.getByLabel('选择本页').check();
        await visible(owner.getByText('已选 20 人', { exact: true }));
        assert.ok(await button(owner, '录取所选').isDisabled());
        await visible(owner.getByText('当前余量不足以录取全部所选人员'));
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
        assert.deepEqual(writes, []);
      } finally {
        owner.off('request', collect);
      }
    });

    await t.test('报名名单跨页勾选后导出所选名单', async () => {
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await owner.getByLabel('选择名单测试1', { exact: true }).check();
      await button(owner, '下一页').click();
      await owner.getByLabel('选择名单测试47', { exact: true }).check();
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
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await owner.getByLabel('选择名单测试1', {exact:true}).check();
      await button(owner, '下一页').click();
      await owner.getByLabel('选择名单测试47', {exact:true}).check();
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
      await owner.goto(web + '/managed/' + first.id + '/roster');
      await owner.getByLabel('选择名单测试1', { exact: true }).check();
      await button(owner, '下一页').click();
      await owner.getByLabel('选择名单测试47', { exact: true }).check();
      await db.registration.updateMany({ where: { activity_id: first.id, student: { account: { display_name: '名单测试1' } } }, data: { version: { increment: 1 } } });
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
      const record = await db.registration.findFirstOrThrow({ where: { activity_id: first.id, student: { account: { display_name: '名单测试5' } } } });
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
      const rev = await db.activityRevision.findFirstOrThrow({
        where: { activity_id: first.id, revision: 1 },
      });
      const date = new Date(Date.parse(rev.content.schedule.starts_at) + 8 * 3600000)
        .toISOString()
        .slice(0, 10);
      await student.setViewportSize({ width: 390, height: 844 });
      await student.goto(web);
      await student.getByLabel('查找活动').fill(rev.content.title);
      await button(student, '搜索').click();
      await button(student, '筛选').click();
      await student.getByLabel('校区', { exact: true }).fill(rev.content.campus);
      await student.getByLabel('校区', { exact: true }).press('Tab');
      await pickOption(student, '报名阶段', '报名中');
      await student.getByLabel('服务日期', { exact: true }).fill(date);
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

    await t.test('日程切换周月，返回后保留所选活动', async () => {
      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(web + '/schedule?date=' + demo.anchor + '&view=chart&unit=week');
      const scale = student.getByRole('group', { name: '时间刻度' });
      await visible(student.locator('.chart tbody tr'));
      const month = new Date(demo.anchor + 'T00:00:00Z');
      const daysInMonth = new Date(
        Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0),
      ).getUTCDate();
      for (const [label, count] of [
        ['月', daysInMonth],
        ['周', 7],
      ]) {
        await scale.getByRole('button', { name: label, exact: true }).click();
        await student.waitForFunction(
          (expected) => document.querySelectorAll('.chart thead svg text').length === expected,
          count,
        );
      }
      const scaleLabels = await scale.evaluate(group =>
        Array.from(group.querySelectorAll('button'), button => button.textContent));
      assert.deepEqual(scaleLabels, ['周', '月']);
      const segment = student.locator('.chart tr').filter({ hasText: '校园服务丙' }).locator('rect[role=button]');
      await segment.focus();
      await student.keyboard.press('Enter');
      await visible(student.getByRole('complementary', { name: '日程详情' }));
      const week = student.url();
      await link(student, '查看真实获批详情').click();
      await student.getByText('查看具体服务时间（3 段）', { exact: true }).click();
      await visible(student.locator('details[open]').getByText(/14:15–15:45/));
      await link(student, '返回日程').click();
      await student.waitForURL(week);
      await visible(student.locator('.chart rect[aria-pressed=true]'));
    });

    await t.test('三端菜单贴合触发框，报名阶段可以选回所有阶段', async () => {
      async function assertAnchor(trigger, list, expectedPlacement) {
        const box = list.locator('xpath=ancestor::*[contains(@class, "el-popper")][1]');
        await box.evaluate(async (el) => {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
        });
        const [anchor, menu] = await Promise.all([trigger.boundingBox(), box.boundingBox()]);
        assert.ok(anchor && menu);
        const placement = await box.getAttribute('data-popper-placement');
        if (expectedPlacement) assert.equal(placement, expectedPlacement);
        assert.ok(Math.abs(menu.x - anchor.x) < 2, JSON.stringify({ anchor, menu }));
        const gap =
          placement === 'top-start'
            ? anchor.y - (menu.y + menu.height)
            : menu.y - (anchor.y + anchor.height);
        assert.ok(Math.abs(gap - 4) < 2, JSON.stringify({ placement, gap, anchor, menu }));
        const view = trigger.page().viewportSize();
        assert.ok(menu.y >= -1 && menu.y + menu.height <= view.height + 1);
        assert.ok(menu.x >= -1 && menu.x + menu.width <= view.width + 1);
      }
      for (const [page, url, width] of [
        [student, web, 390],
        [owner, web + '/managed-schedule', 1440],
        [teacher, admin + '/schedule', 390],
      ]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(url);
        if (width === 390) await button(page, '筛选').click();
        const { trigger, list } = await openOptions(page, '报名阶段');
        await assertAnchor(trigger, list);
        assert.equal(await list.getByRole('option').first().innerText(), '所有阶段');
        await list.getByRole('option', { name: '报名中', exact: true }).click();
        await page.waitForURL((u) => u.searchParams.get('phase') === 'open');
        await pickOption(page, '报名阶段', '所有阶段');
        await page.waitForURL((u) => !u.searchParams.has('phase'));
      }
      await teacher.setViewportSize({ width: 1440, height: 900 });
      await teacher.goto(admin + '/schedule');
      for (const [label, initial, choice, key, value] of [
        ['校区', '所有校区', '沙河校区', 'campus', '沙河校区'],
        ['活动状态', '所有状态', '已发布', 'status', 'published'],
        ['展示版本', '工作版本', '获批版本', 'revision', 'published'],
        ['负责人', '所有负责人', demo.pagedOwner.display_name, 'owner', demo.pagedOwner.id],
      ]) {
        const { trigger, list } = await openOptions(teacher, label);
        await assertAnchor(trigger, list);
        assert.equal(await list.getByRole('option').first().innerText(), initial);
        await list.getByRole('option', { name: choice, exact: true }).click();
        await teacher.waitForURL((u) => u.searchParams.get(key) === value);
        await pickOption(teacher, label, initial);
        await teacher.waitForURL((u) =>
          key === 'revision' ? u.searchParams.get(key) === 'working' : !u.searchParams.has(key),
        );
      }
      const ongoing = teacher.getByRole('checkbox', { name: '进行中' });
      await ongoing.check();
      await teacher.waitForURL((u) => u.searchParams.get('ongoing') === '1');
      await ongoing.uncheck();
      await teacher.waitForURL((u) => !u.searchParams.has('ongoing'));
      const reviewStatus = teacher.getByRole('group', { name: '审核状态' });
      await button(reviewStatus, '待审核').click();
      await teacher.waitForURL((u) => u.searchParams.get('pending') === '1');
      await button(reviewStatus, '全部').click();
      await teacher.waitForURL((u) => !u.searchParams.has('pending'));
      let previousList;
      for (const label of ['校区', '报名阶段', '活动状态', '展示版本', '负责人', '校区']) {
        const { trigger, list } = await openOptions(teacher, label);
        if (previousList) await previousList.waitFor({ state: 'hidden' });
        await assertAnchor(trigger, list);
        assert.equal(await list.getAttribute('aria-label'), label);
        previousList = list;
      }
      await teacher.keyboard.press('Escape');
      await teacher.setViewportSize({ width: 1280, height: 320 });
      await teacher.goto(admin + '/schedule');
      const { trigger, list } = await openOptions(teacher, '报名阶段');
      await assertAnchor(trigger, list, 'top-start');
      await teacher.evaluate(() => window.scrollTo(0, 140));
      await assertAnchor(trigger, list);
      await teacher.setViewportSize({ width: 1140, height: 600 });
      await assertAnchor(trigger, list);
      await teacher.keyboard.press('Escape');
      await list.waitFor({ state: 'hidden' });
      await teacher.setViewportSize({ width: 1440, height: 900 });
    });

    await t.test('审核日程左右日期箭头、日历和视图按钮按当前时间刻度切换', async () => {
      for (const width of [390, 1440]) {
        await teacher.setViewportSize({ width, height: 844 });
        await teacher.goto(admin + '/schedule?date=2026-11-18&unit=week');
        const trigger = teacher.getByRole('button', { name: /^查看日期/ });
        await trigger.click();
        const dateBox = teacher.locator('.schedule-date-menu:visible');
        await dateBox.waitFor();
        await dateBox.evaluate(async (el) => {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})));
        });
        const [box, anchor] = await Promise.all([dateBox.boundingBox(), trigger.boundingBox()]);
        const expectedLeft = Math.max(6, Math.min(anchor.x, width - box.width - 6));
        assert.ok(Math.abs(box.x - expectedLeft) <= 2);
        assert.ok(
          Math.min(
            Math.abs(box.y - (anchor.y + anchor.height + 4)),
            Math.abs(anchor.y - (box.y + box.height + 4)),
          ) <= 2,
        );
        await dateBox.getByRole('button', { name: '下个月', exact: true }).click();
        await dateBox.getByRole('button', { name: '选择 2026-12-31', exact: true }).click();
        await teacher.waitForURL((u) => u.searchParams.get('date') === '2026-12-31');
        await trigger.click();
        const dateInput = dateBox.getByRole('textbox', { name: '输入日期' });
        await dateInput.fill('2026-02-30');
        await dateInput.press('Enter');
        await visible(dateBox.getByRole('alert'));
        await dateInput.fill('2026-12-31');
        await dateInput.press('Enter');
        await dateBox.waitFor({ state: 'hidden' });
        const scale = teacher.getByRole('group', { name: '时间刻度' });
        for (const [label, previous, next, nextDate, backDate] of [
          ['周', '上一周', '下一周', '2027-01-04', '2026-12-28'],
          ['月', '上个月', '下个月', '2027-01-01', '2026-12-01'],
        ]) {
          await scale.getByRole('button', { name: label, exact: true }).click();
          const [before, dateButton, after] = await Promise.all([
            button(teacher, previous).boundingBox(),
            trigger.boundingBox(),
            button(teacher, next).boundingBox(),
          ]);
          assert.ok(
            before.x + before.width <= dateButton.x + 1 &&
              dateButton.x + dateButton.width <= after.x + 1,
          );
          assert.ok(Math.abs(before.y + before.height / 2 - (after.y + after.height / 2)) <= 1);
          await button(teacher, next).click();
          await teacher.waitForURL((u) => u.searchParams.get('date') === nextDate);
          await button(teacher, previous).click();
          await teacher.waitForURL((u) => u.searchParams.get('date') === backDate);
        }
        // 审核端省略复位控件，日期只经日历与箭头调整。
        assert.equal(await button(teacher, '今天').count(), 0);
        assert.equal(
          await scale.getByRole('button', { name: '月', exact: true }).getAttribute('aria-pressed'),
          'true',
        );
        for (const [label, view] of [
          ['列表', 'list'],
          ['时间轴', 'chart'],
        ]) {
          await button(teacher, label).click();
          await teacher.waitForURL((u) => u.searchParams.get('view') === view);
          assert.equal(await button(teacher, label).getAttribute('aria-pressed'), 'true');
        }
        await fits(teacher);
      }
    });

    await t.test('审核日程移除时间指针，桌面和手机选中同一活动可查看完整服务日期', async () => {
      await teacher.setViewportSize({ width: 890, height: 900 });
      await teacher.goto(
        admin + '/schedule?date=' + demo.anchor + '&unit=week&view=chart&q=' +
          encodeURIComponent('校园服务丙'),
      );
      const row = teacher.locator('.chart tbody tr').filter({ hasText: '校园服务丙' });
      await visible(row);
      assert.equal(await teacher.getByRole('slider').count(), 0);
      assert.equal(await teacher.locator('.now-line').count(), 0);
      assert.equal(await row.locator('rect[role=button]').count(), 1);
      await row.locator('rect[role=button]').click();
      const detail = teacher.getByRole('complementary', { name: '日程详情' });
      await visible(detail.getByText(demo.before + ' 至 ' + demo.anchor, {exact:true}));
      assert.equal(await detail.getByText('报名截止').count(), 0);
      const touch = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        storageState: await teacher.context().storageState(),
      });
      try {
        const phone = await touch.newPage();
        await phone.goto(
          admin + '/schedule?date=' + demo.anchor + '&unit=week&view=chart&q=' +
            encodeURIComponent('校园服务丙'),
        );
        await phone.locator('.chart tr').filter({hasText:'校园服务丙'}).locator('rect[role=button]').tap();
        await phone.waitForURL((u) => u.searchParams.has('item'));
        await visible(phone.getByRole('complementary', { name: '日程详情' }));
        await visible(phone.locator('.schedule-detail').getByText(demo.before + ' 至 ' + demo.anchor, {exact:true}));
      } finally {
        await touch.close();
      }
      await teacher.setViewportSize({ width: 1440, height: 900 });
    });

    await t.test('日程 1-5 日程分页可重试，详情返回只补读到所选页，候选跨页可用', async (t) => {
      await student.setViewportSize({ width: 1440, height: 900 });
      const query = '?' + new URLSearchParams({ date: demo.paged, unit: 'week', view: 'list', q: '分页演示' });
      const timeline = (url) => url.pathname === '/api/v1/timeline';
      const requested = [];
      const recordPage = (req) => {
        const url = new URL(req.url());
        if (timeline(url)) requested.push(Number(url.searchParams.get('page')));
      };
      student.on('request', recordPage);
      t.after(() => student.off('request', recordPage));
      t.after(() => db.activity.deleteMany({ where: { activity_code: { startsWith: 'TL-92' } } }));
      const failOnce = (route) => route.fulfill({ status: 503, body: '' });
      const pageOnly = (page) => (url) => timeline(url) && url.searchParams.get('page') === page;

      await student.goto(web + '/schedule' + query);
      const rows = student.locator('.schedule-list li');
      await visible(student.getByText('41 项（已显示 20）', { exact: false }));
      await student.route(pageOnly('2'), failOnce, { times: 1 });
      await student.locator('.schedule-more button').click();
      await button(student, '重试').click();
      await visible(student.getByText('41 项（已显示 40）', { exact: false }));
      assert.deepEqual(requested, [1, 2, 1, 2], '追加只读下一页，失败时整段重试');
      assert.match(await rows.first().innerText(), /分页演示 01/);
      await rows.filter({ hasText: '分页演示 21' }).getByRole('button').first().click();
      const detail = student.getByRole('complementary', { name: '日程详情' });
      await visible(detail);
      const selectedUrl = student.url();
      await link(student, '查看真实获批详情').click();
      await visible(student.getByRole('heading', { name: '分页演示 21', exact: true }));
      requested.length = 0;
      await student.route(pageOnly('1'), failOnce, { times: 1 });
      await link(student, '返回日程').click();
      await button(student, '重新读取').click();
      await visible(detail.getByRole('heading', { name: '分页演示 21' }));
      await visible(student.getByText('41 项（已显示 40）', { exact: false }));
      assert.deepEqual(requested, [1, 1, 2], '重新读取首页后只补到选中页');
      assert.equal(student.url(), selectedUrl);
      await pickOption(student, '活动状态', '已发布');
      await student.waitForURL((url) => url.searchParams.get('status') === 'published');
      await visible(detail.getByRole('heading', { name: '分页演示 21' }));
      assert.equal(new URL(student.url()).searchParams.get('item'), new URL(selectedUrl).searchParams.get('item'));
      await student.locator('.schedule-more button').click();
      await student.locator('.schedule-more').waitFor({ state: 'detached' });
      assert.equal(await rows.count(), 41);

      // 第 21 项的负责人只在第 2 页出现，首屏仍应可选。
      await teacher.setViewportSize({ width: 1440, height: 900 });
      await teacher.goto(admin + '/schedule' + query);
      await visible(teacher.locator('.schedule-list li').first());
      assert.equal(await teacher.locator('.schedule-list li').count(), 20);
      const { list } = await openOptions(teacher, '负责人');
      await list.getByRole('option', { name: demo.pagedOwner.display_name, exact: true }).click();
      await teacher.waitForURL((u) => u.searchParams.get('owner') === demo.pagedOwner.id);
      await visible(teacher.locator('.schedule-list li').first());
      assert.equal(await teacher.locator('.schedule-list li').count(), 1);
      await pickOption(teacher, '负责人', '所有负责人');
      await visible(teacher.getByText('41 项（已显示 20）', { exact: false }));
    });

    await t.test('切换筛选时重新聚焦并读取失败，重试仍只显示新条件的结果', async () => {
      await student.goto(web + '/schedule?unit=week&view=list&date=' + demo.anchor);
      const rows = student.locator('.schedule-list li');
      await visible(rows.first());
      const pattern = (url) => url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === '没有匹配的活动';
      const pending = await holdResponse(student, pattern, { status: 503 });
      const search = student.getByRole('searchbox');
      await search.fill('没有匹配的活动');
      await search.press('Enter');
      await pending.received;
      try {
        await student.evaluate(() => window.dispatchEvent(new Event('focus')));
        await settleRender(student);
        assert.equal(await rows.count(), 0);
      } finally {
        await pending.release();
      }
      await visible(button(student, '重新读取'));
      assert.equal(await rows.count(), 0);
      await button(student, '重新读取').click();
      await visible(student.getByText('该窗口和筛选条件下没有活动'));
    });

    await t.test('日程 1-7 切换展示版本不展示旧稿，权限收回时清空数据和详情', async () => {
      const pending = await db.activity.findUniqueOrThrow({
        where: { activity_code: demoActivities.pending.code },
      });
      const latest = await db.activityRevision.findFirstOrThrow({
        where: { activity_id: pending.id },
        orderBy: { revision: 'desc' },
      });
      const title = latest.content.title;
      const pendingDay = latest.content.schedule.starts_at.slice(0, 10);
      await teacher.setViewportSize({ width: 1440, height: 900 });
      await teacher.goto(
        admin + '/schedule?date=' + pendingDay + '&unit=week&view=list&revision=working&q=' +
          encodeURIComponent(title),
      );
      await visible(teacher.locator('.schedule-list li').first());
      await teacher.locator('.schedule-list li').first().getByRole('button').first().click();
      const detail = teacher.getByRole('complementary', { name: '日程详情' });
      await visible(detail.getByRole('heading', { name: title }));
      // 刷新在途时切到获批版本：旧工作稿的行与详情在切换那一刻撤下，不等旧响应收尾。
      const inflight = await holdResponse(
        teacher,
        (url) =>
          url.pathname === '/api/v1/timeline' && url.searchParams.get('revision_scope') === 'working',
      );
      await teacher.evaluate(() => window.dispatchEvent(new Event('focus')));
      await inflight.received;
      const published = await holdResponse(teacher, url =>
        url.pathname === '/api/v1/timeline' && url.searchParams.get('revision_scope') === 'published');
      await pickOption(teacher, '展示版本', '获批版本');
      try {
        await published.received;
        await visible(teacher.getByText('正在读取活动日程…'));
        assert.equal(await teacher.locator('.schedule-list li').count(), 0, '切换那一刻旧工作稿的行即不可见');
        assert.equal(await teacher.locator('.schedule-detail').count(), 0);
      } finally {
        await inflight.release();
        await published.release();
      }
      await visible(teacher.getByText('该窗口和筛选条件下没有活动'));
      assert.equal(
        await teacher.locator('.schedule-list li').count(),
        0,
        '随后到达的旧响应不把旧稿写回',
      );

      // 权限被收回：清空旧管理数据与已打开详情。
      await teacher.goto(
        admin + '/schedule?date=' + pendingDay + '&unit=week&view=list&revision=working&q=' +
          encodeURIComponent(title),
      );
      await visible(teacher.locator('.schedule-list li').first());
      await teacher.locator('.schedule-list li').first().getByRole('button').first().click();
      await visible(teacher.getByRole('complementary', { name: '日程详情' }));
      await teacher.route('**/api/v1/timeline**', (route) => route.fulfill({ status: 503, body: '' }), { times: 1 });
      await teacher.evaluate(() => window.dispatchEvent(new Event('focus')));
      await visible(teacher.getByText('状态待刷新，请重试', { exact: false }));
      assert.ok(await teacher.locator('.schedule-detail').isVisible());
      await teacher.route('**/api/v1/timeline**', (route) =>
        route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'forbidden',
            message: '当前身份无权执行此操作',
            request_id: randomUUID(),
          }),
        }),
      );
      try {
        await button(teacher, '重试').click();
        await visible(teacher.getByText(/无权查看该日程范围/));
      } finally {
        await teacher.unroute('**/api/v1/timeline**');
      }
      assert.equal(await teacher.locator('.schedule-list li').count(), 0);
      assert.equal(await teacher.locator('.schedule-detail').count(), 0);
      assert.equal(new URL(teacher.url()).searchParams.has('item'), false);
    });

    await t.test('审核日程时间轴同时显示进行中与待审核', async () => {
      const now = Date.now();
      const workingStart = now + 5 * 86400000;
      const account = await db.account.findUniqueOrThrow({ where: { username: '0000000003' } });
      const approved = await db.activityRevision.findFirstOrThrow({
        where: { activity_id: first.id, revision: 1 },
      });
      const revised = await db.activity.create({
        data: {
          activity_code: 'TL-9301',
          status: 'published',
          working_revision: 2,
          published_revision: 1,
          members: { create: { account_id: account.id, member_role: 'owner' } },
          revisions: {
            create: [
              {
                revision: 1,
                revision_state: 'approved',
                approved_at: new Date(),
                created_by: account.id,
                content: {
                  ...approved.content,
                  title: '待审修订演示',
                  schedule: {
                    schedule_type: 'continuous',
                    starts_at: new Date(now - 1800_000).toISOString(),
                    ends_at: new Date(now + 1800_000).toISOString(),
                  },
                },
              },
              {
                revision: 2,
                revision_state: 'pending_review',
                created_by: account.id,
                content: {
                  ...approved.content,
                  title: '待审修订演示',
                  schedule: {
                    schedule_type: 'continuous',
                    starts_at: new Date(workingStart).toISOString(),
                    ends_at: new Date(workingStart + 5400_000).toISOString(),
                  },
                },
              },
            ],
          },
        },
      });
      await db.activityReview.create({
        data: { activity_id: revised.id, revision: 2, submitted_by: account.id },
      });
      try {
        await teacher.setViewportSize({ width: 1200, height: 900 });
        for (const [revision, instant] of [['working', workingStart], ['published', now]]) {
          const date = new Date(instant + 8 * 3600_000).toISOString().slice(0, 10);
          await teacher.goto(
            admin + '/schedule?date=' + date + '&unit=month&view=chart&revision=' + revision +
              '&q=' + encodeURIComponent('待审修订演示'),
          );
          const row = teacher.locator('.chart tbody tr').filter({ hasText: '待审修订演示' });
          await visible(row);
          const meta = await row.locator('small').innerText();
          assert.match(meta, /进行中/);
          assert.match(meta, /待审核/);
        }
      } finally {
        await db.activityReview.deleteMany({ where: { activity_id: revised.id } });
        await db.activity.delete({ where: { id: revised.id } });
      }
    });

    await t.test('撤回或驳回后工作区和表单回到获批版本，原内容可再次选用', async (t) => {
      await owner.goto(web + '/managed/' + first.id + '/edit');
      const title = owner.getByLabel('活动标题', { exact: true });
      await title.fill('准备撤回的标题');
      await button(owner, '保存草稿').click();
      await visible(owner.getByRole('heading', { name: '准备撤回的标题', exact: true }));
      await button(owner, '提交审核').click();
      await owner.getByLabel('撤回原因').fill('调整后重送');
      let withdrawals = 0;
      const countWithdraw = req => { if (req.method() === 'POST' && req.url().endsWith('/withdraw')) withdrawals++; };
      owner.on('request', countWithdraw);
      t.after(() => owner.off('request', countWithdraw));
      const dialog = owner.getByRole('dialog', { name: '撤回送审' });
      await button(owner, '撤回送审').click();
      await visible(dialog.getByText(/准备撤回的标题/));
      await button(dialog, '取消').click();
      assert.equal(await owner.getByLabel('撤回原因').inputValue(), '调整后重送');
      assert.equal(withdrawals, 0);
      await button(owner, '撤回送审').click();
      await button(dialog, '确认撤回').click();
      await visible(owner.getByRole('heading', { name: demoActivities.open.title, exact: true }));
      assert.equal(withdrawals, 1);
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
      await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
      await visible(owner.getByText(/处理意见.*沿用原安排/));
      assert.equal(await title.inputValue(), demoActivities.open.title);
    });

    await t.test('学生申请、负责人单人录取，学生查看结果与入群方式', async () => {
      await student.goto(web);
      await link(student, demoActivities.open.title).click();
      const instructions = '录取后向负责人领取群号';
      assert.equal(await student.getByText(instructions, { exact: true }).count(), 0);
      assert.equal(await student.getByLabel('申请说明').count(), 0);
      await button(student, '申请报名').click();
      await visible(button(student, '已提交，待审核'));

      await link(student.locator('.activity-detail'), '我的报名').click();
      const record = await holdResponse(student, url => url.pathname.endsWith('/me/registrations') && url.searchParams.has('id'));
      await link(student, '办理与进度').click();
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
      const withdrawalWrites = [];
      const countWrite = req => { if (req.method() === 'POST' && req.url().endsWith('/' + original + '/withdraw')) withdrawalWrites.push(req); };
      student.on('request', countWrite);
      try {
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
      } finally { student.off('request', countWrite); }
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
      await link(student, '我的报名').click();
      await visible(student.locator('.summary-list li').filter({ hasText: demoActivities.open.title }));
      await visible(student.getByText('已录取', { exact: true }));
      await link(student, '查看活动详情').click();
      await visible(student.getByText(instructions, { exact: true }));
      await link(student, '返回我的报名').click();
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

    await t.test('学生和负责人办理退出与恢复，保留原报名', async () => {
      await link(student, '办理与进度').click();
      const detail = student.url();
      await student.getByLabel('申请原因').fill('时间冲突');
      const refreshed = student.waitForResponse(r => r.url().includes('/me/exit-requests?'));
      await student.evaluate(() => window.dispatchEvent(new Event('focus')));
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
        await student.evaluate(() => window.dispatchEvent(new Event('focus')));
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
      const queueReads = [];
      const countReads = req => {
        const url = new URL(req.url());
        if (req.method() === 'GET' && url.pathname.endsWith('/exit-requests'))
          queueReads.push(url.searchParams.has('request_id') ? 'detail' : 'list');
      };
      owner.on('request', countReads);
      await link(owner, '退出与恢复').click();
      const entry = owner.getByRole('link', { name: /^处理申请 · 体验学生/ });
      await entry.click();
      await visible(button(owner, '批准退出'));
      await visible(entry);
      owner.off('request', countReads);
      assert.deepEqual(queueReads, ['list', 'detail']);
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
      await button(student, '申请恢复报名').click();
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
      const wrongListReads = [];
      const recordLookup = req => {
        const url = new URL(req.url());
        if (url.pathname.endsWith('/exit-requests') && !url.searchParams.has('request_id')) wrongListReads.push(req.url());
      };
      owner.on('request', recordLookup);
      try {
        await owner.goto(restorationUrl.split('?')[0] + '?request_page=2');
        await heldLookup.received;
        await settleRender(owner);
        assert.deepEqual(wrongListReads, []);
      } finally {
        owner.off('request', recordLookup);
        await heldLookup.release();
      }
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
      const requests = [];
      for (const name of ['名单测试10', '名单测试11']) {
        const r = await db.registration.findFirstOrThrow({ where: { activity_id: first.id, status: 'accepted', student: { account: { display_name: name } } } });
        requests.push(await db.exitRequest.create({ data: { registration_id: r.id, reason: '期末课程调整' } }));
      }
      const [a,b] = requests;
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

    await t.test('每周活动在手机展示报名和时长，停办与调期经审核后公开', async () => {
      const approved = await db.activityRevision.findFirstOrThrow({
        where: { activity_id: first.id, revision: 1 },
      });
      const day = 86400000;
      const beijingToday = new Date(Date.now() + 8 * 3600000);
      const offset = (6 - beijingToday.getUTCDay() + 7) % 7;
      const firstSaturday = offset < 2 ? offset + 7 : offset;
      const dateAt = (days) =>
        new Date(beijingToday.getTime() + days * day).toISOString().slice(0, 10);
      const content = {
        ...approved.content,
        title: '图书馆志愿服务',
        campus: '沙河校区',
        location: '图书馆',
        description: '协助图书整理、书架归位与阅读区引导。',
        beneficiaries: '在校师生',
        meeting_point: '图书馆一层服务台',
        transport_notes: '校内步行到达',
        precautions: '请携带工作手套',
        related_notes: '书架按馆藏区分组',
        hours_rule_text: '以实际服务记录为准',
        capacity: 30,
        registration_opens_at: dateAt(-1) + 'T09:00:00+08:00',
        registration_closes_at: dateAt(firstSaturday - 1) + 'T18:00:00+08:00',
        schedule: {
          schedule_type: 'weekly',
          duration_start_date: dateAt(firstSaturday),
          duration_end_date: dateAt(firstSaturday + 28),
          weekly_slots: [{ weekday: 6, start_time: '14:00', end_time: '16:00', end_day_offset: 0 }],
        },
      };
      const weekly = await db.activity.create({
        data: {
          activity_code: 'UI-0021',
          status: 'published',
          working_revision: 1,
          published_revision: 1,
          members: { create: { account_id: approved.created_by, member_role: 'owner' } },
          revisions: {
            create: {
              revision: 1,
              revision_state: 'approved',
              approved_at: new Date(),
              created_by: approved.created_by,
              content,
            },
          },
        },
      });
      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(web);
      await visible(link(student, content.title));
      await student.setViewportSize({ width: 390, height: 844 });
      await fits(student);
      await student.goto(web + '/?page=1&q=' + encodeURIComponent(content.title));
      const request = student.waitForResponse((r) =>
        r.url().endsWith('/api/v1/activities/' + weekly.id),
      );
      await link(student, content.title).click();
      assert.ok((await request).ok());
      await visible(student.locator('.facts').getByText(content.schedule.duration_start_date + ' 至 ' + content.schedule.duration_end_date));
      assert.equal(await student.getByText('每周参加报名在活动群内完成').count(), 0);
      const label = student.locator('.facts dt').filter({hasText:'报名截止'});
      assert.equal(await label.evaluate(el => { const r = document.createRange(); r.selectNodeContents(el.lastChild); return r.getClientRects().length; }), 1);
      await visible(student.getByText('报名中', { exact: true }));
      await visible(student.getByText('请携带工作手套', {exact:true}));
      await visible(student.getByText('书架按馆藏区分组', {exact:true}));
      await fits(student);
      const cutoff = await student.locator('.facts mark').boundingBox();
      const action = await button(student, '申请报名').boundingBox();
      assert.ok(
        cutoff && action && cutoff.y + cutoff.height < action.y && action.y + action.height <= 844,
      );
      assert.ok(await button(student, '申请报名').isEnabled());
      await link(student, '返回活动列表').click();
      assert.equal(new URL(student.url()).searchParams.get('q'), content.title);
      assert.equal(new URL(student.url()).searchParams.get('page'), '1');
      await owner.goto(web + '/managed/' + weekly.id + '/edit');
      const location = owner.getByLabel('活动地点', {exact:true});
      await location.fill('图书馆一层');
      await button(owner, '保存草稿').click();
      await visible(owner.getByText('草稿已保存', {exact:true}));
      const saved = await db.activityRevision.findFirstOrThrow({where:{activity_id:weekly.id}, orderBy:{revision:'desc'}});
      assert.deepEqual(saved.content.schedule, content.schedule);
      assert.equal(saved.content.location, '图书馆一层');
      const originalDay = dateAt(firstSaturday + 7), replacement = dateAt(firstSaturday + 8);
      await button(owner, '添加停办日期').click();
      await owner.getByLabel('停办日期 1', { exact: true }).fill(originalDay);
      const peerDay = dateAt(firstSaturday + 14);
      const parallel = await owner.context().newPage();
      try {
        await parallel.goto(owner.url());
        await button(parallel, '添加停办日期').click();
        await parallel.getByLabel('停办日期 1', { exact: true }).fill(peerDay);
        await button(parallel, '保存草稿').click();
        await visible(parallel.getByText('草稿已保存', { exact: true }));
        await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
        await button(owner, '刷新版本并复核').click();
        const conflict = owner.getByRole('region', { name: '周期例外版本冲突' });
        await visible(conflict.getByText(originalDay, { exact: true }));
        assert.equal(await owner.getByLabel('停办日期 1', { exact: true }).inputValue(), peerDay);
        await button(owner, '添加停办日期').click();
        await owner.getByLabel('停办日期 2', { exact: true }).fill(originalDay);
      } finally { await parallel.close(); }
      await button(owner, '添加补充时段').click();
      await owner.getByLabel('补充时段 1 开始').fill(replacement + 'T13:30');
      await owner.getByLabel('补充时段 1 结束').fill(replacement + 'T15:30');
      await button(owner, '保存草稿').click();
      await button(owner, '提交审核').click();
      await visible(owner.getByText('已送审，内容已冻结', { exact: true }));
      await student.goto(web + '/activities/' + weekly.id);
      await visible(student.getByRole('heading', { name: content.title, exact: true }));
      await visible(student.getByText('每周六 14:00–16:00（北京时间）', { exact: true }));
      assert.equal(await student.getByRole('heading', { name: '停办与调期' }).count(), 0);
      const review = await db.activityReview.findFirstOrThrow({ where: { activity_id: weekly.id, status: 'pending' } });
      await teacher.goto(admin + '/reviews/' + review.id);
      await visible(teacher.getByRole('heading', { name: '逐字段差异' }));
      await button(teacher, '批准发布').click();
      await visible(teacher.getByText('已批准发布', { exact: true }));
      await student.reload();
      await visible(student.getByText([peerDay, originalDay].join('、'), { exact: true }));
      await visible(student.getByText(/13:30[\s\S]*15:30/));
      await student.goto(web + '/activities/' + first.id);
      await visible(student.getByText('活动日期', {exact:true}));
      assert.equal(await student.getByText('单次活动', {exact:true}).count(), 0);
      assert.equal(await student.getByText('每周参加报名在活动群内完成').count(), 0);
    });
    await t.test('新建按日活动：标题草稿、补全送审、分钟滚轮和管理日程', async () => {
      await owner.setViewportSize({ width: 1440, height: 900 });
      const date = offset => new Date(Date.now() + 8 * 3600000 + offset * 86400000).toISOString().slice(0,10);
      await owner.goto(web);
      await link(owner, '新建活动').click();
      await owner.getByLabel('活动标题', { exact: true }).fill('跨校区图书整理');
      await button(owner, '保存草稿').click();
      await owner.waitForURL(/managed\/[\w-]+\/edit/);
      const editUrl = owner.url();
      await owner.goto(web + '/managed');
      await visible(owner.getByText('日期待定', { exact: true }));
      await owner.goto(editUrl);
      await button(owner, '提交审核').click();
      await visible(owner.getByRole('list', { name: '待修正字段' }));
      await owner.waitForFunction(() => document.activeElement?.id === 'activity-beneficiaries');
      for (const [label, value] of Object.entries({
        服务对象: '全校师生',
        服务内容: '整理书架',
        活动地点: '图书馆',
        集合地点: '一层服务台',
        交通说明: '校内步行',
        计划名额: '10',
        '联系方式 1': '13800000000',
        入群方式: '群号 123456',
        时长认定说明: '以实际服务为准',
      }))
        await owner.getByLabel(label, { exact: true }).fill(value);
      assert.equal(await button(owner,'展开选填项').count(),0);
      await owner.getByLabel('注意事项',{exact:true}).fill('进馆前签到');
      await owner.getByLabel('相关说明',{exact:true}).fill('资料由馆方提供');
      await pickOption(owner,'报名方式','分批报名');
      await button(owner,'添加报名项').click();
      const batch = owner.getByRole('group',{name:'报名项 1',exact:true});
      await batch.getByLabel('第 1 项岗位').fill('图书整理');
      await batch.getByLabel('录取人数').fill('9');
      await batch.getByLabel('候补人数').fill('6');
      await batch.getByLabel('全天').check();
      await batch.getByLabel('服务日期').fill(date(2));
      await batch.getByRole('button',{name:'复制报名项'}).click();
      const dayTwo = owner.getByRole('group',{name:'报名项 2',exact:true});
      await dayTwo.getByLabel('服务日期').fill(date(3));
      await dayTwo.getByLabel('第 2 项岗位').fill('引导读者');
      await owner.getByLabel('允许多岗').check();
      await owner.getByLabel('允许多时段').check();
      await button(owner,'添加题目').click();
      await owner.getByLabel('第 1 题题目').fill('是否参加过培训');
      await owner.getByLabel('第 1 题选项 1').fill('参加过');
      await owner.getByLabel('第 1 题选项 2').fill('首次参加');
      await button(owner,'添加题目').click();
      await pickOption(owner,'第 2 题题型','填空题');
      await owner.getByLabel('第 2 题题目').fill('可协助的工作');
      await button(owner,'添加题目').click();
      await pickOption(owner,'第 3 题题型','多选题');
      await owner.getByLabel('第 3 题题目').fill('熟悉的区域');
      await owner.getByLabel('第 3 题选项 1').fill('阅览室');
      await owner.getByLabel('第 3 题选项 2').fill('服务台');
      await button(owner, '新增联系方式').click();
      await owner.getByLabel('联系方式 2', {exact:true}).fill('Library_old');
      await button(owner, '新增联系方式').click();
      await owner.getByLabel('联系方式 3', {exact:true}).fill('library@example.org');
      await button(owner, '删除联系方式 2').click();
      assert.equal(await owner.getByLabel('联系方式 2',{exact:true}).inputValue(), 'library@example.org');
      await button(owner, '新增联系方式').click();
      await owner.getByLabel('联系方式 3',{exact:true}).fill('13900000000');
      await pickOption(owner, '校区', '沙河及西土城校区');
      await owner.getByLabel('群二维码', { exact: true }).setInputFiles({
        name: 'group.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kSAAAAAASUVORK5CYII=',
          'base64',
        ),
      });
      await visible(owner.getByAltText('入群二维码预览'));
      await owner.waitForFunction(() => document.querySelector('.group-qr')?.naturalWidth > 0);
      for (const [label, day] of [
        ['活动开始日期', date(2)],
        ['活动结束日期', date(3)],
        ['预计时长导入日期', date(5)],
        ['报名开放日期', date(-1)],
        ['报名截止日期', date(2)],
      ])
        await chooseDate(owner, label, day);
      assert.equal(await owner.locator('.field.invalid').count(), 0);
      assert.equal(await owner.locator('.field').filter({hasText:'预计结果公布日期'}).count(), 0);
      const time = owner.getByRole('combobox', { name: '报名截止时分' });
      await time.click();
      const clock = owner.locator('.activity-clock:visible');
      await visible(clock);
      assert.equal(await clock.locator('.el-time-spinner__list').count(), 2);
      const minutes = clock.locator('.el-time-spinner__list').nth(1);
      for (let attempt = 0; attempt < 5; attempt++) {
        await minutes.locator('.is-active').hover();
        await owner.mouse.wheel(0, 64);
        try {
          await owner.waitForFunction(() => {
            const list = document.querySelectorAll('.activity-clock .el-time-spinner__list')[1];
            return !!list && list.querySelector('.is-active')?.textContent?.trim() !== '00';
          }, null, { timeout: 2000 });
          break;
        } catch (error) {
          if (attempt === 4) throw error;
        }
      }
      await time.press('ArrowRight');
      await time.press('ArrowDown');
      await clock.getByText('确定', { exact: true }).click();
      const chosen = await time.inputValue();
      assert.match(chosen, /^\d{2}:\d{2}$/);
      assert.notEqual(chosen, '09:00');
      await owner.setViewportSize({ width: 390, height: 844 });
      await time.click();
      await time.press('ArrowDown');
      await clock.getByText('取消', { exact: true }).click();
      assert.equal(await time.inputValue(), chosen);
      await fits(owner);
      await button(owner, '保存草稿').click();
      await visible(owner.getByText('草稿已保存', { exact: true }));
      await owner.reload();
      assert.equal(await owner.getByLabel('联系方式 3',{exact:true}).inputValue(),'13900000000');
      assert.ok((await button(owner,'预计时长导入日期').innerText()).includes(date(5)));
      assert.equal(await time.inputValue(), chosen);
      await owner.waitForFunction(() => document.querySelector('.group-qr')?.naturalWidth > 0);
      assert.equal(await owner.getByLabel('第 2 项岗位').inputValue(),'引导读者');
      assert.equal(await owner.getByLabel('第 3 题选项 2').inputValue(),'服务台');
      await button(owner, '提交审核').click();
      await visible(owner.getByText('已送审，内容已冻结', { exact: true }));
      const activityId = new URL(editUrl).pathname.split('/')[2];
      const review = await db.activityReview.findFirstOrThrow({where:{activity_id:activityId,status:'pending'}});
      await teacher.goto(admin + '/reviews/' + review.id);
      await visible(teacher.getByRole('heading',{name:'报名人数汇总'}));
      await visible(teacher.getByText(/是否参加过培训[\s\S]*首次参加/).last());
      await button(teacher,'批准发布').click();
      await visible(teacher.getByText('已批准发布',{exact:true}));
      await student.goto(web + '/activities/' + activityId);
      const detail = student.locator('.activity-detail');
      await visible(detail.getByRole('heading', {name:'服务时长'}));
      assert.equal(await detail.getByText(/结果公布|录取说明|报名说明/).count(), 0);
      const opens = detail.locator('dt').filter({hasText:'报名开放'});
      assert.ok((await opens.locator('+ dd').innerText()).replaceAll('/','-').includes(date(-1)));
      assert.equal(await opens.locator('+ dd + dt').innerText(), '报名截止');
      const importDate = detail.getByText('预计时长导入日期', {exact:true});
      for (const width of [390, 1440]) {
        await student.setViewportSize({width, height:900});
        assert.equal(await importDate.locator('+ dd').innerText(), date(5));
        for (const field of [importDate, importDate.locator('+ dd time')]) {
          assert.equal(await field.evaluate(el => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length;
          }), 1);
        }
        await fits(student);
      }
      await button(student,'联系负责人').click();
      const contactDialog = student.getByRole('dialog',{name:'联系负责人'});
      for (const text of ['13800000000','library@example.org','13900000000'])
        await visible(contactDialog.getByText(text,{exact:true}));
      await button(contactDialog,'关闭').click();
      for (const unit of ['week', 'month']) {
        await owner.goto(web + '/managed-schedule?date=' + date(2) + '&view=chart&unit=' + unit);
        const row = owner.locator('.chart tbody tr').filter({ hasText: '跨校区图书整理' });
        await visible(row);
        assert.equal(
          await owner.locator('.now-line, .chart thead path[fill="#003399"]').count(),
          0,
        );
        await row.getByRole('button').first().click();
        await visible(owner.getByRole('complementary', { name: '日程详情' }));
      }
      const signup = student.locator('form.signup');
      await signup.getByRole('checkbox',{name:/图书整理/}).check();
      await signup.getByRole('checkbox',{name:/引导读者/}).check();
      await signup.getByRole('radio',{name:'首次参加'}).check();
      await signup.getByRole('textbox',{name:'可协助的工作'}).fill('核对书号');
      await signup.getByRole('checkbox',{name:'阅览室'}).check();
      await button(student,'申请报名').click();
      await visible(student.getByText('已提交 2 项报名',{exact:true}));
      await owner.setViewportSize({width:1440,height:900});
      await owner.goto(web + '/managed/' + activityId + '/roster');
      await owner.locator('tbody tr').filter({hasText:'引导读者'}).getByRole('button',{name:/查看/}).click();
      await button(owner,'设为候补此人').click();
      await visible(owner.getByText('已将体验学生设为候补',{exact:true}));
      await link(owner, '活动设置').click();
      await link(owner.getByRole('navigation',{name:'活动工作区'}),'编辑与送审').click();
      const parallel = await owner.context().newPage();
      try {
        await parallel.goto(editUrl);
        await owner.getByLabel('第 1 题题目').fill('是否完成岗前培训');
        const firstPool = parallel.getByRole('group',{name:'报名项 1',exact:true});
        await firstPool.getByLabel('录取人数').fill('10');
        await button(parallel,'保存草稿').click();
        await visible(parallel.getByText('草稿已保存',{exact:true}));
        await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
        await visible(button(owner, '刷新版本并复核'));
        const rebase = await holdResponse(owner, url => url.pathname === '/api/v1/organizer/activities/' + editUrl.split('/').at(-2));
        await button(owner,'刷新版本并复核').click();
        try {
          await rebase.received;
          await visible(owner.locator('#activity-form[aria-busy="true"]'));
          assert.ok(await owner.getByLabel('第 1 题题目').isDisabled());
        } finally { await rebase.release(); }
        await visible(owner.locator('#activity-form[aria-busy="false"]'));
        assert.equal(await owner.getByLabel('第 1 题题目').inputValue(),'是否完成岗前培训');
        assert.equal(await owner.getByRole('group',{name:'报名项 1',exact:true}).getByLabel('录取人数').inputValue(),'10');
        await button(owner,'保存草稿').click();
        await visible(owner.getByText('草稿已保存',{exact:true}));

        await parallel.reload();
        await parallel.getByLabel('第 1 题题目').fill('已参加培训的时间');
        await owner.getByLabel('第 1 题题目').fill('本地培训确认');
        await button(parallel,'保存草稿').click();
        await visible(parallel.getByText('草稿已保存',{exact:true}));
        await owner.evaluate(() => window.dispatchEvent(new Event('focus')));
        await button(owner,'刷新版本并复核').click();
        const conflict = owner.getByRole('region',{name:'报名问卷版本冲突'});
        await visible(conflict);
        assert.equal(await button(owner,'保存草稿').isDisabled(),true);
        await conflict.getByText('对照本地与最新内容').click();
        assert.match(await conflict.innerText(),/已参加培训的时间/);
        assert.match(await conflict.innerText(),/本地培训确认/);
        await button(conflict,'采用最新内容').click();
        assert.equal(await owner.getByLabel('第 1 题题目').inputValue(),'已参加培训的时间');
      } finally { await parallel.close(); }
      await owner.getByLabel('相关说明',{exact:true}).fill('核对服务台领取资料');
      await button(owner,'保存草稿').click();
      await visible(owner.getByText('草稿已保存',{exact:true}));
      await button(owner,'提交审核').click();
      await visible(owner.getByText('已送审，内容已冻结',{exact:true}));
      const amendment = await db.activityReview.findFirstOrThrow({where:{activity_id:activityId,status:'pending'}});
      await teacher.goto(admin + '/reviews/' + amendment.id);
      await visible(teacher.locator('.diff').getByText('核对服务台领取资料',{exact:true}));
      const overview = teacher.getByRole('region',{name:'报名人数汇总'});
      const pending = overview.getByRole('row').filter({hasText:'图书整理'});
      const waitlisted = overview.getByRole('row').filter({hasText:'引导读者'});
      assert.deepEqual(await pending.locator('td').allTextContents(),['1','0 / 9','0 / 6']);
      assert.deepEqual(await waitlisted.locator('td').allTextContents(),['0','0 / 9','1 / 6']);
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
      let id, key;
      await owner.route('**' + endpoint, async route => {
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        id = (await response.json()).data[0].id;
        key = route.request().headers()['idempotency-key'];
        await route.abort('failed');
      }, { times: 1 });
      await button(owner, '提交登记').click();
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
      await button(row(teacher), '审核异常').click();
      await teacher.getByLabel('异常处理原因').fill('核对签到记录');
      await button(row(teacher), '认定违规').click();
      await visible(teacher.getByRole('status').filter({hasText:'已认定违规'}));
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
      await student.evaluate(() => window.dispatchEvent(new Event('focus')));
      await visible(violations.getByText('记录编号 ' + fillers[0].id));
      assert.equal(await violations.getByText('记录编号 ' + id).count(), 0);
      await db.incident.deleteMany({where: {id: {in: fillers.map(record => record.id)}}});
      await student.reload();
      await visible(row(student).getByText('已撤销', {exact:true}));
      await visible(violations.getByText('暂无个人违规记录'));
    });
    await t.test('交接响应丢失后以原键重试，两个旧窗口分别看到实际接任人', async () => {
      const stale = await owner.context().newPage();
      stale.setDefaultTimeout(8000);
      const endpoint = '/organizer/activities/' + first.id + '/transfer-owner';
      async function prepare(page, name) {
        await page.goto(web + '/managed/' + first.id);
        await page.getByText('交接主负责人', { exact: true }).click();
        await pickOption(page, '接任协作者', new RegExp(name));
        await page.getByLabel('交接原因').fill('现场换班');
      }
      try {
        await prepare(stale, '兼任审核员');
        await prepare(owner, '同学丙');
        let firstKey;
        await owner.route('**' + endpoint, async route => {
          firstKey = await route.request().headerValue('idempotency-key');
          assert.equal((await route.fetch()).status(), 200);
          await route.abort('failed');
        }, { times: 1 });
        await button(owner, '确认交接').click();
        await visible(owner.getByRole('alert').filter({ hasText: '交接结果未确认' }));
        const replay = owner.waitForResponse(response => response.url().endsWith(endpoint));
        await button(owner, '重试交接').click();
        const response = await replay;
        assert.equal(response.status(), 404);
        assert.ok(firstKey);
        assert.equal(await response.request().headerValue('idempotency-key'), firstKey);
        await visible(owner.getByRole('status').filter({ hasText: '主负责人已交接给同学丙' }));
        assert.equal(await owner.getByLabel('接任协作者').count(), 0);

        await button(stale, '确认交接').click();
        await visible(stale.getByRole('status').filter({ hasText: '已核对活动成员，当前主负责人是同学丙' }));

        await prepare(helper, '同学甲');
        await button(helper, '确认交接').click();
        await visible(helper.getByRole('status').filter({ hasText: '主负责人已交接给同学甲' }));
        await teacher.goto(admin + '/manage/audit');
        await teacher.getByLabel('对象 ID').fill(first.id);
        await button(teacher, '查询').click();
        const audit = teacher.getByRole('table', { name: '审计记录' });
        const transfer = audit.getByRole('row').filter({ hasText: 'transfer_activity_owner' }).filter({ hasText: first.id }).first();
        await transfer.getByText('查看变更').click();
        await visible(transfer.getByText(first.id));
      } finally {
        await stale.close();
      }
    });
    await t.test('主负责人添加协作者并交接，移除原负责人后旧会话失去活动权限', async () => {
      async function addAfterQualificationRestored(page, studentNo, errorMessage) {
        const reason = page.getByLabel('添加原因');
        const submit = button(page, '确认添加协作者');
        const limit = '现场引导'.repeat(125);
        await reason.fill(limit + '甲');
        assert.equal(await reason.inputValue(), limit);

        // 核对成功后资格到期，提交时由真实接口返回字段校验错误。
        const { account_id } = await db.student.findUniqueOrThrow({ where: { student_no: studentNo } });
        const where = { account_id_role: { account_id, role: 'organizer' } };
        const { expires_at } = await db.roleGrant.findUniqueOrThrow({ where });
        await db.roleGrant.update({ where, data: { expires_at: new Date(0) } });
        try {
          const failed = page.waitForResponse(response => response.url().endsWith('/members')
            && response.request().method() !== 'GET');
          await submit.click();
          assert.equal((await failed).status(), 422);
          await visible(page.getByText(errorMessage, { exact: true }));
          assert.equal(await reason.inputValue(), limit);
        } finally {
          await db.roleGrant.update({ where, data: { expires_at } });
        }
        await reason.fill('资格复核' + limit.slice(4));
        await submit.click();
      }

      await joined.setViewportSize({ width: 390, height: 900 });
      await joined.goto(web + '/managed/' + first.id);
      await visible(joined.getByText('当前账号无法访问此活动', { exact: true }));
      await owner.goto(web + '/managed');
      await link(owner, demoActivities.open.title).click();
      await owner.getByText('添加协作者', {exact:true}).click();
      const number = owner.getByLabel('协作者学号');
      await number.fill('0000000003');
      await button(owner, '查找负责人').click();
      const card = owner.getByRole('region', {name:'候选人核对'});
      await visible(card.getByText('同学乙 · 0000000003'));
      await visible(card.getByText(/仅获得本活动的协作权限/));
      await number.fill('0000000001');
      assert.equal(await card.count(), 0);
      await number.fill('0000000003');
      await button(owner, '查找负责人').click();
      await addAfterQualificationRestored(owner, '0000000003', '该账号当前没有有效的负责人资格，请重新核对');
      await visible(owner.getByText('同学乙已加入本活动，身份为协作者'));
      await number.fill('0000000003');
      await button(owner, '查找负责人').click();
      await visible(owner.getByText('已是本活动协作者，无需重复添加'));
      await joined.reload();
      await visible(joined.getByText(/你是本活动的协作者/));
      assert.equal(await joined.getByText('添加协作者', {exact:true}).count(), 0);
      await fits(joined);
      await owner.getByText('交接主负责人', { exact: true }).click();
      await pickOption(owner, '接任协作者', '同学乙 · 0000000003');
      await visible(owner.getByText(/你将保留协作者身份/));
      await owner.getByLabel('交接原因').fill('现场换班');
      await button(owner, '确认交接').click();
      await visible(owner.getByRole('status').filter({ hasText: '主负责人已交接给同学乙' }));
      await visible(owner.getByText(/你是本活动的协作者/));
      await joined.reload();
      await visible(joined.getByText('交接主负责人', { exact: true }));
      assert.equal(await owner.getByRole('button', { name: /移除协作者/ }).count(), 0);
      await link(owner.getByRole('navigation', { name: '活动工作区' }), '报名管理').click();
      await visible(owner.locator('.status-filters'));
      await visible(owner.getByRole('table').getByText(/名单测试/));
      const remove = button(joined, '移除协作者 同学甲');
      await visible(remove);
      assert.ok(await remove.evaluate(button => {
        const table = button.closest('.scroll-table');
        return table.scrollWidth <= table.clientWidth + 1 && button.getBoundingClientRect().height >= 44;
      }), '手机上完整显示协作者操作');
      await remove.click();
      const dialog = joined.getByRole('dialog', { name: '移除协作者' });
      await visible(dialog.getByText(new RegExp(demoActivities.open.title + '.*同学甲.*0000000002')));
      assert.equal(await button(joined, '确认移除').isDisabled(), true);
      await button(joined, '取消').click();
      await remove.click();
      await joined.getByLabel('移除原因').fill('现场工作已交接');
      await fits(joined);
      await button(joined, '确认移除').click();
      await visible(joined.getByText('已从本活动移除同学甲'));
      assert.equal(await remove.count(), 0);
      await owner.getByRole('button', { name: /^已录取/ }).click();
      await visible(owner.getByText(lostTeamMessage, { exact: true }));
      assert.equal(await owner.locator('.status-filters').count(), 0);
      assert.equal(await owner.getByRole('table').count(), 0);
      assert.equal(await owner.getByText('协作者', { exact: true }).count(), 0);
      await link(owner, '返回我的管理活动').click();
      await visible(owner.getByRole('heading', { name: '我的管理活动' }));
      await owner.goto(web + '/managed/' + first.id + '/attendance');
      await visible(owner.getByText('当前账号无法访问此活动', { exact: true }));
      await link(owner, '我的').click();
      await visible(owner.getByRole('heading', { name: '同学甲' }));
      await link(owner, '我的时长').click();
      await visible(owner.getByText(/共 \d+ 条记录/));
      await link(teacher, '账号与角色').click();
      await teacher.getByLabel('学生学号').fill('0000000003');
      await button(teacher, '查询账号').click();
      await button(teacher, '收回负责人资格').click();
      await teacher.getByLabel('办理原因').fill('负责人离任');
      await visible(teacher.getByText(/若其担任主负责人，请到「活动团队」筛选待接管活动/));
      await button(teacher, '确认收回资格').click();
      await visible(teacher.getByText('已收回负责人资格，学生身份保留'));
      await link(teacher, '活动团队').click();
      await teacher.getByLabel('仅看待接管活动').check();
      await teacher.getByLabel('活动名称或编号').fill(demoActivities.open.code);
      await button(teacher, '查询活动').click();
      const teamRow = teacher.getByRole('listitem').filter({ has: link(teacher, demoActivities.open.title) });
      await visible(teamRow.getByText('待接管', { exact: true }));
      await visible(teamRow.getByText(/主负责人 同学乙/));
      await link(teacher, demoActivities.open.title).click();
      await visible(teacher.getByText('当前没有负责人角色'));
      await teacher.getByLabel('接任人学号').fill('0000000002');
      await button(teacher, '核对接任人').click();
      await visible(teacher.getByText('同学甲 · 0000000002', { exact: true }));
      await addAfterQualificationRestored(teacher, '0000000002', '新增成员和接任人均须具有有效负责人资格');
      await visible(teacher.getByText('同学甲已加入活动，请核对交接信息并填写交接原因'));
      assert.equal(await teacher.getByLabel('交接原因').inputValue(), '');
      await teacher.getByLabel('交接原因').fill('老师核对后办理');
      await button(teacher, '确认重新指定').click();
      await visible(teacher.getByText('同学甲已接任主负责人'));
      await visible(teacher.getByRole('heading', { name: '当前主负责人：同学甲' }));
      const team = teacher.getByRole('table', { name: '活动成员' });
      for (const [name, role] of [['同学甲', '主负责人'], ['同学乙', '协作者']]) {
        const row = team.getByRole('row').filter({ has: teacher.getByRole('rowheader', { name, exact: true }) });
        await visible(row.getByText(role, { exact: true }));
      }
      await button(teacher, '移除协作者 同学乙').click();
      await teacher.getByLabel('移除原因').fill('离任交接完成');
      await button(teacher, '确认移除').click();
      await visible(teacher.getByText('已从本活动移除同学乙'));
      await link(teacher, '返回活动团队').click();
      await visible(teacher.getByText('当前筛选范围内没有待接管活动'));
      assert.equal(await teacher.getByLabel('活动名称或编号').inputValue(), demoActivities.open.code);
      await teacher.getByLabel('仅看待接管活动').uncheck();
      await visible(teamRow.getByText(/主负责人 同学甲/));
      assert.equal(await teamRow.getByText('待接管', { exact: true }).count(), 0);
      await owner.goto(web + '/managed/' + first.id);
      await visible(owner.getByText('交接主负责人', { exact: true }));
      await joined.goto(web + '/mine');
      await visible(joined.getByRole('heading', { name: '同学乙' }));
      assert.equal(await joined.getByRole('link', { name: '活动管理', exact: true }).count(), 0);
    });
    await t.test('老师从学生档案停用甲、核实后恢复，两个原学生窗口均须重新登录', async () => {
      const extra = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
      const second = await extra.newPage();
      second.setDefaultTimeout(8000);
      const teams = await teacher.context().newPage();
      teams.setDefaultTimeout(8000);
      const loginAgain = async page => {
        await page.getByLabel('账号', { exact: true }).fill('0000000002');
        await page.getByLabel('当前密码').fill(password);
        await button(page, '登录').click();
        await visible(button(page, '退出登录'));
      };
      try {
        await second.goto(web + '/mine');
        await loginAgain(second);
        await teacher.goto(admin + '/manage/students');
        await teacher.setViewportSize({ width: 390, height: 844 });
        await teacher.getByLabel('学号或姓名').fill('0000000002');
        await button(teacher, '查询').click();
        await link(teacher, '核对同学甲的账号').click();
        await accountSecurity(teacher).click();
        await button(teacher, '停用账号').click();
        await visible(teacher.getByText('停用账号 · 同学甲（0000000002）'));
        await visible(teacher.getByText(/重新启用后，如负责人资格仍有效/));
        await teacher.getByLabel('办理原因').fill('学生暂离试点');
        await fits(teacher);
        await button(teacher, '确认停用').click();
        await visible(teacher.getByText('学生账号已停用，所有旧会话已撤销'));
        await teams.goto(admin + '/manage/teams?q=P2026-0001&owner_unavailable=true');
        await visible(teams.getByText('待接管', { exact: true }));
        await link(teams, demoActivities.open.title).click();
        await visible(teams.getByText('账号已停用', { exact: true }));
        for (const page of [owner, second]) {
          await page.goto(web + '/mine');
          await visible(button(page, '登录'));
        }
        await accountSecurity(teacher).click();
        await button(teacher, '启用账号').click();
        await teacher.getByLabel('办理原因').fill('已核对本期名单');
        assert.equal(await button(teacher, '确认启用').isDisabled(), true);
        await teacher.getByLabel('已核实该学生仍在学院核定试点范围内').check();
        await button(teacher, '确认启用').click();
        await visible(teacher.getByText('学生账号已恢复启用，原会话仍然失效'));
        await link(teams, '返回活动团队').click();
        await visible(teams.getByText('当前筛选范围内没有待接管活动'));
        await second.reload();
        await visible(button(second, '登录'));
        await loginAgain(owner);
        await link(teacher, '返回学生档案').click();
        await visible(link(teacher, '核对同学甲的账号'));
        assert.equal(await teacher.getByLabel('学号或姓名').inputValue(), '0000000002');
      } finally {
        await teacher.setViewportSize({ width: 1440, height: 900 });
        await teams.close();
        await extra.close();
      }
    });

    await t.test('接管末页最后一项后返回有效页码，保留待接管筛选', async () => {
      const unavailable = await db.account.create({ data: {
        username: 'team.off.duty', display_name: '待接管负责人', active: false, roles: {create: {role: 'organizer'}},
      } });
      await createScheduleDataset(db, { count: 21, codePrefix: 'TEAM-END-', titlePrefix: '交接验收',
        date: firstDate, ownerUsername: unavailable.username });
      await teacher.goto(admin + '/manage/teams?owner_unavailable=true&q=TEAM-END-&page=2');
      await link(teacher, '交接验收 21').click();
      await teacher.getByLabel('接任人学号').fill('0000000004');
      await button(teacher, '核对接任人').click();
      await teacher.getByLabel('添加原因').fill('接任协作');
      await button(teacher, '确认添加协作者').click();
      await teacher.getByLabel('交接原因').fill('办理交接');
      await button(teacher, '确认重新指定').click();
      await visible(teacher.getByRole('heading', { name: '当前主负责人：同学丙' }));
      await link(teacher, '返回活动团队').click();
      await visible(link(teacher, '交接验收 01'));
      assert.equal(await teacher.getByRole('link', { name: /^交接验收/ }).count(), 20);
      assert.ok(await teacher.getByLabel('仅看待接管活动').isChecked());
    });

    await t.test('负责人可放弃取消活动，审核后台核对同一活动后可确认取消', async () => {
      const { codes } = await createScheduleDataset(db, {
        count: 1, codePrefix: 'CONFIRM-CANCEL-', titlePrefix: '活动取消演示',
        date: firstDate, ownerUsername: '0000000002',
      });
      const activity = await db.activity.findUniqueOrThrow({ where: { activity_code: codes[0] } });
      await owner.goto(web + '/managed/' + activity.id);
      await button(owner, '取消活动').click();
      const prompt = owner.getByRole('dialog', { name: '取消活动' });
      await visible(prompt.getByText(/确定取消「活动取消演示 1」/));
      assert.ok(await button(prompt, '确认取消活动').isDisabled());
      await prompt.getByLabel('取消原因').fill('暂缓决定');
      await owner.keyboard.press('Escape');
      const discard = owner.getByRole('dialog', { name: '放弃未保存的内容？' });
      await button(discard, '继续编辑').click();
      assert.equal(await prompt.getByLabel('取消原因').inputValue(), '暂缓决定');
      await button(prompt, '返回').click();
      await button(discard, '确认放弃').click();
      await prompt.waitFor({ state: 'hidden' });
      assert.equal((await db.activity.findUniqueOrThrow({ where: { id: activity.id } })).status, 'published');

      await teacher.goto(admin + '/manage/teams/' + activity.id);
      await button(teacher, '取消活动').click();
      const review = teacher.getByRole('dialog', { name: '取消活动' });
      await review.getByLabel('取消原因').fill('服务场地关闭');
      await button(review, '确认取消活动').click();
      await visible(teacher.getByText('取消原因 · 服务场地关闭'));
      assert.equal((await db.activity.findUniqueOrThrow({ where: { id: activity.id } })).status, 'cancelled');
    });
  });
});
