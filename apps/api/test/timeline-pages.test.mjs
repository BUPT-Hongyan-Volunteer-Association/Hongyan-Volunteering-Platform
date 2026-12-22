import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import {
  atTime, createScheduleDataset, createScheduleDemo, createRevisionPair, createWeeklyRevisionPair, dailySchedule, presetRegistration,
  publishSchedules, updateScheduleActivity,
} from './timeline-fixture.mjs';

import { withPages, shiftDay, link, button, fits, visible, openOptions, pickOption, focusPage, holdResponse, settleRender } from './page-environment.mjs';

const timelineRequest = url => url.pathname === '/api/v1/timeline';

function requestedPages(t, page, match = timelineRequest) {
  const requested = [];
  const record = request => {
    const url = new URL(request.url());
    if (match(url)) requested.push(Number(url.searchParams.get('page')));
  };
  page.on('request', record);
  t.after(() => page.off('request', record));
  return requested;
}

async function publicSchedulePage(browserPage, date, q, page) {
  const url = new URL('/api/v1/timeline', browserPage.url());
  const monday = shiftDay(date, -((new Date(date).getUTCDay() + 6) % 7));
  url.search = new URLSearchParams({
    scope: 'public', from: atTime(monday, '00:00'), to: atTime(shiftDay(monday, 7), '00:00'),
    q, page: String(page), page_size: '20',
  }).toString();
  const response = await browserPage.request.get(url.href);
  assert.equal(response.status(), 200);
  return (await response.json()).data;
}

test('日程范围、一致性与权限', { timeout: 10 * 60_000 }, async t => {
  await withPages(t, async ({ web, admin, browser, student, owner, joined, teacher, db, first, firstDate }) => {
    function dataset(t, codePrefix, titlePrefix, date, count = 41, extra) {
      t.after(() => db.activity.deleteMany({ where: { activity_code: { startsWith: codePrefix } } }));
      return createScheduleDataset(db, { codePrefix, titlePrefix, date, count, extra });
    }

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

    await t.test('打开和关闭日程详情时保留当前列表和键盘焦点', async t => {
      const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
      await dataset(t, 'TL-DETAIL-', '日程打开详情', today, 1);
      await owner.setViewportSize({width:1440,height:900});
      await owner.goto(web + '/schedule?view=list');
      const row = owner.locator('.schedule-list li').filter({hasText:'日程打开详情'});
      await visible(row);
      assert.equal(new URL(owner.url()).searchParams.has('date'), false);
      const requests = [];
      const record = req => { if (new URL(req.url()).pathname === '/api/v1/timeline') requests.push(req.url()); };
      owner.on('request', record);
      t.after(() => owner.off('request', record));
      const initial = await row.elementHandle();
      await row.getByRole('button').first().click();
      await visible(owner.getByRole('complementary',{name:'日程详情'}));
      await button(owner,'返回日程').click();
      await settleRender(owner);
      assert.ok(await initial.evaluate(el => el.isConnected && el.contains(document.activeElement)));
      assert.deepEqual(requests, []);
    });

    // 空窗口和默认定位依赖原始种子。完成后再加入当日、跨日和分页活动。
    const demo = await createScheduleDemo(db);
    const { anchor, paged } = demo;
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

    await t.test('审核日程时间轴同时显示进行中与待审核', async () => {
      const now = Date.now();
      const workingStart = now + 5 * 86400000;
      const continuous = (from, to) => ({
        schedule_type: 'continuous', starts_at: new Date(from).toISOString(), ends_at: new Date(to).toISOString(),
      });
      const revised = await createRevisionPair(db, {
        activityCode: 'TL-9301', owner: demo.pagedOwner, content: { ...first.revisions[0].content, title: '待审修订演示' },
        approved: continuous(now - 1800_000, now + 1800_000),
        pending: continuous(workingStart, workingStart + 5400_000),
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

    await t.test('日程 1-1 审核改期后返回原日程保留条件并重读', async (t) => {
      const date = anchor;
      const title = '改期审核';
      const pair = await createWeeklyRevisionPair(db, {
        activityCode: 'TL-9401',
        title,
        date,
        ownerUsername: '0000000003',
      });
      await presetRegistration(db, { activityCode: 'TL-9401', studentNo: '0000000001', status: 'accepted' });
      t.after(async () => {
        await db.registration.deleteMany({
          where: { activity: { activity_code: { in: ['TL-9401'] } } },
        });
        await db.activityReview.deleteMany({
          where: { activity: { activity_code: { in: ['TL-9401'] } } },
        });
        await db.activity.deleteMany({ where: { activity_code: { in: ['TL-9401'] } } });
      });

      await teacher.setViewportSize({ width: 1440, height: 900 });
      const scheduleAt = (revision) =>
        admin +
        '/schedule?date=' +
        date +
        '&unit=week&view=list&revision=' +
        revision +
        '&q=' +
        encodeURIComponent(title);
      const detail = teacher.getByRole('complementary', { name: '日程详情' });
      const row = teacher.locator('.schedule-list li').filter({ hasText: title });
      const mineAt =
        web + '/mine/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title);
      const mineRow = student.locator('.schedule-list li').filter({ hasText: title });

      const changedDates = date + ' 至 ' + pair.pending.duration_end_date;
      await teacher.goto(scheduleAt('published'));
      await visible(row);
      assert.equal(await row.locator('.service-period').innerText(), date);
      await teacher.goto(scheduleAt('working'));
      await visible(row);
      assert.equal(await row.locator('.service-period').innerText(), changedDates);
      assert.match(await row.locator('.meta-line').innerText(), /待审核/);

      // 驳回后保留选中活动，日程恢复为获批版本的日期。
      await row.getByRole('button').first().click();
      await visible(detail.getByRole('heading', { name: title }));
      assert.equal(new URL(teacher.url()).searchParams.get('item'), pair.activity.id);
      const beforeReject = new URL(teacher.url());
      await link(teacher, '查看待审版本').click();
      await visible(button(teacher, '驳回'));
      await teacher.getByLabel('审核意见（驳回必填）').fill('按原安排执行');
      await button(teacher, '驳回').click();
      await visible(teacher.getByRole('status').filter({ hasText: '已驳回' }));
      await link(teacher, '返回日程').click();
      await teacher.waitForURL((url) => url.pathname === '/schedule');
      await visible(teacher.getByText('已驳回', { exact: true }));
      await visible(detail.getByText(date, {exact:true}));
      assert.equal(new URL(teacher.url()).searchParams.get('item'), pair.activity.id);
      const afterReject = new URL(teacher.url());
      for (const key of ['date', 'unit', 'view', 'revision', 'q'])
        assert.equal(afterReject.searchParams.get(key), beforeReject.searchParams.get(key));
      await visible(row);
      assert.equal(await row.locator('.service-period').innerText(), date);

      // 学生端仍见获批版 A。
      await student.goto(mineAt);
      await visible(mineRow);
      assert.equal(await mineRow.locator('.service-period').innerText(), date);

      // 批准：驳回后重新提交同一 B（rev 3），批准后学生端见 B。
      const submitted = (
        await db.activityRevision.findFirstOrThrow({
          where: { activity_id: pair.activity.id, revision: 1 },
        })
      ).content;
      await db.activityRevision.create({
        data: {
          activity_id: pair.activity.id,
          revision: 3,
          revision_state: 'pending_review',
          created_by: pair.owner.id,
          content: { ...submitted, schedule: pair.pending },
        },
      });
      await db.activity.update({ where: { id: pair.activity.id }, data: { working_revision: 3 } });
      await db.activityReview.create({
        data: {
          activity_id: pair.activity.id,
          revision: 3,
          previous_revision: 1,
          submitted_by: pair.owner.id,
        },
      });

      await teacher.goto(scheduleAt('working'));
      await visible(row);
      assert.equal(await row.locator('.service-period').innerText(), changedDates);
      assert.match(await row.locator('.meta-line').innerText(), /待审核/);
      await row.getByRole('button').first().click();
      await visible(detail.getByRole('heading', { name: title }));
      const beforeApprove = new URL(teacher.url());
      await link(teacher, '查看待审版本').click();
      await visible(button(teacher, '批准发布'));
      await button(teacher, '批准发布').click();
      await visible(teacher.getByRole('status').filter({ hasText: '已批准发布' }));
      await link(teacher, '返回日程').click();
      await teacher.waitForURL((url) => url.pathname === '/schedule');
      await visible(teacher.getByText('已批准发布', { exact: true }));
      const afterApprove = new URL(teacher.url());
      for (const key of ['date', 'unit', 'view', 'revision', 'q'])
        assert.equal(afterApprove.searchParams.get(key), beforeApprove.searchParams.get(key));
      await visible(detail.getByText(changedDates, {exact:true}));
      assert.equal(afterApprove.searchParams.get('item'), beforeApprove.searchParams.get('item'));
      assert.doesNotMatch(await row.locator('.meta-line').innerText(), /待审核/);

      // 学生现在看到新获批的完整日期。
      await student.goto(mineAt);
      await visible(mineRow);
      assert.equal(await mineRow.locator('.service-period').innerText(), changedDates);

      // 只看待审核：处理完成后活动移出结果，页面给出空态。
      await teacher.goto(
        admin +
          '/schedule?date=' +
          date +
          '&unit=week&view=list&pending=1&q=' +
          encodeURIComponent(title),
      );
      await visible(teacher.getByText('该窗口和筛选条件下没有活动'));
      assert.equal(await teacher.locator('.schedule-list li').count(), 0);
      assert.equal(await teacher.locator('svg[aria-label="时间刻度"]').count(), 0);

      // 保留旧录取的历史档案允许本人从日程和「我的参与」进入获批详情。
      await db.activity.update({ where: { id: pair.activity.id }, data: { status: 'archived' } });
      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(mineAt);
      await mineRow.getByRole('button').first().click();
      await link(student, '查看真实获批详情').click();
      await student.waitForURL(url => url.pathname === '/activities/' + pair.activity.id);
      await visible(student.getByRole('heading', { name: title, exact: true }));
      assert.equal(new URL(student.url()).searchParams.get('scope'), 'mine');
      assert.equal(await button(student, '申请报名').count(), 0);
      await link(student.locator('.activity-detail'), '我的参与').click();
      const participation = student.getByRole('article').filter({ hasText: title });
      await visible(participation.getByText('已归档 · 查看记录'));
      await visible(participation.getByRole('link', {name: /查看报名记录/}));
      assert.equal(await participation.getByRole('link', {name: /办理与进度/}).count(), 0);
      await link(participation, '查看活动详情').click();
      await visible(student.getByRole('heading', { name: title, exact: true }));
    });

    await t.test('日程 1-2 报名与交接改变可见范围', async (t) => {
      const date = anchor;
      const username = '0000000002';
      const schedule = dailySchedule(date);
      await publishSchedules(db, username, [
        { code: 'TL-9411', title: '范围变化甲', schedule },
        { code: 'TL-9412', title: '交接演示甲', schedule },
        { code: 'TL-9413', title: '交接演示乙', schedule },
      ]);
      const removeOwner = activity_code => db.activityMember.deleteMany({
        where: { activity: { activity_code }, account: { username }, member_role: 'owner' },
      });
      t.after(async () => {
        await db.registration.deleteMany({
          where: { activity: { activity_code: { startsWith: 'TL-941' } } },
        });
        await db.activity.deleteMany({ where: { activity_code: { startsWith: 'TL-941' } } });
      });

      // 报名关系决定「我的日程」的可见范围：录取可见，退出消失，恢复再出现。
      await student.setViewportSize({ width: 1440, height: 900 });
      await presetRegistration(db, { activityCode: 'TL-9411', studentNo: '0000000001', status: 'accepted' });
      await student.goto(
        web + '/mine/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent('范围变化甲'),
      );
      const mineRow = student.locator('.schedule-list li').filter({ hasText: '范围变化甲' });
      await visible(mineRow);
      await presetRegistration(db, { activityCode: 'TL-9411', studentNo: '0000000001', status: 'exited' });
      await focusPage(student);
      await visible(student.getByText('该窗口和筛选条件下没有活动'));
      assert.equal(await mineRow.count(), 0);
      await presetRegistration(db, { activityCode: 'TL-9411', studentNo: '0000000001', status: 'accepted' });
      await focusPage(student);
      await visible(mineRow);

      // 负责人被移出单项活动：时间轴与列表一起移除，自己的其他活动保留。
      const managedAt = (view) =>
        web +
        '/managed-schedule?date=' +
        date +
        '&unit=week&view=' +
        view +
        '&q=' +
        encodeURIComponent('交接演示');
      await owner.goto(managedAt('chart'));
      const chartRows = owner.locator('.chart tbody tr');
      await visible(chartRows.first());
      assert.equal(await chartRows.count(), 2);
      await removeOwner('TL-9413');
      await focusPage(owner);
      await chartRows.filter({ hasText: '交接演示乙' }).waitFor({ state: 'detached' });
      assert.equal(await chartRows.count(), 1);

      // 列表里正选着的活动被移出：详情一起关闭，只留下仍然可见的活动。
      await owner.goto(managedAt('list'));
      const managedRows = owner.locator('.schedule-list li');
      await visible(managedRows.first());
      assert.equal(await managedRows.count(), 1);
      await managedRows.first().getByRole('button').first().click();
      const detail = owner.getByRole('complementary', { name: '日程详情' });
      await visible(detail.getByRole('heading', { name: '交接演示甲' }));
      await removeOwner('TL-9412');
      await focusPage(owner);
      await visible(owner.getByText('所选活动已移出当前日期或筛选范围'));
      assert.equal(await managedRows.count(), 0);
      assert.equal(await owner.locator('.schedule-detail').count(), 0);
    });

    await t.test('日程 1-3 分页期间数据变化后重校准', async (t) => {
      const date = shiftDay(paged, 7);
      const title = '重校准演示';
      await dataset(t, 'TL-96', title, date);
      await student.setViewportSize({ width: 1440, height: 900 });
      const requested = requestedPages(t, student);
      await student.goto(
        web + '/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title),
      );
      const rows = student.locator('.schedule-list li');
      await visible(student.getByText('41 项（已显示 20）', { exact: false }));

      // 排序最靠前的活动移出窗口：已加载页的 total 与新页不一致，只有整段重读能校准。
      await updateScheduleActivity(db, 'TL-9601', { schedule: dailySchedule(shiftDay(date, 7)) });
      requested.length = 0;
      await student.locator('.schedule-more button').click();
      await visible(student.getByText(/^40 项/));
      // 第二页与已加载首页属于不同结果集。
      assert.deepEqual(requested, [2, 1, 2], '范围发生变化后整段重读');

      // 已加载范围与同条件服务端结果逐项一致，无重复无缺口。
      const server = await Promise.all([1, 2].map((n) => publicSchedulePage(student, date, title, n)));
      const expected = server.flatMap((page) => page.items.map((item) => item.title));
      const shown = await rows.evaluateAll((items) =>
        items.map((li) => li.querySelector('.row-button')?.textContent?.trim()),
      );
      assert.deepEqual(shown, expected);
      assert.equal(new Set(shown).size, shown.length);
      assert.equal(shown.includes(title + ' 01'), false);

      // 同一个已加载范围在时间轴视图上再核一次：行标题取自 tr > th 内 strong，逐项相等且无重复。
      await button(student, '时间轴').click();
      const chartRows = student.locator('.chart tbody tr');
      await visible(chartRows.first());
      assert.equal(await chartRows.count(), expected.length);
      const chartTitles = await student
        .locator('.chart tbody tr > th strong')
        .evaluateAll((items) => items.map((node) => node.textContent.trim()));
      assert.deepEqual(chartTitles, expected);
      assert.equal(new Set(chartTitles).size, chartTitles.length);
      await button(student, '列表').click();

      // 活动标识取自同一结果，刷新后范围仍完整、选中保留。
      await rows.first().getByRole('button').first().click();
      const detail = student.getByRole('complementary', { name: '日程详情' });
      await visible(detail.getByRole('heading', { name: expected[0] }));
      assert.equal(
        new URL(student.url()).searchParams.get('item'),
        server[0].items[0].activity_id,
      );
      requested.length = 0;
      await focusPage(student);
      await visible(detail.getByRole('heading', { name: expected[0] }));
      assert.deepEqual([...requested].sort((a, b) => a - b), [1, 2], '刷新重读已加载的两页');

      // 调整当天服务时刻后，侧栏仍指向同一活动。
      await updateScheduleActivity(db, server[0].items[0].activity_code, { schedule: dailySchedule(date, '11:00') });
      await focusPage(student);
      await visible(detail.getByRole('heading', {name:expected[0]}));
      assert.equal(new URL(student.url()).searchParams.get('item'), server[0].items[0].activity_id);
      assert.equal(await rows.count(), 40);
      assert.ok((await rows.first().innerText()).includes(expected[0]));
    });

    await t.test('日程 1-4 深分页刷新请求上限', async (t) => {
      const date = shiftDay(paged, 14);
      const title = '深页演示';
      const created = await dataset(t, 'TL-95', title, date, 1001);

      await teacher.setViewportSize({ width: 1440, height: 900 });
      const query = 'date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title);
      const timeline = (url) =>
        url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === title;
      const last = await db.activity.findUniqueOrThrow({ where: { activity_code: created.codes.at(-1) } });
      await teacher.goto(admin + '/schedule?' + query + '&item=' + last.id);
      const detail = teacher.getByRole('complementary', { name: '日程详情' });
      await detail.getByRole('heading', { name: '深页演示 1001' }).waitFor({ timeout: 60000 });
      const expectedPages = Array.from({ length: 51 }, (_, i) => i + 1);

      const claimed = [];
      const live = new Set();
      let peak = 0;
      const threeHeld = Promise.withResolvers();
      let heldCount = 0;
      const track = (request) => {
        const url = new URL(request.url());
        if (!timeline(url)) return;
        claimed.push(Number(url.searchParams.get('page')));
        live.add(request);
        peak = Math.max(peak, live.size);
      };
      const settle = (request) => live.delete(request);
      teacher.on('request', track);
      teacher.on('requestfinished', settle);
      teacher.on('requestfailed', settle);
      t.after(() => {
        teacher.off('request', track);
        teacher.off('requestfinished', settle);
        teacher.off('requestfailed', settle);
      });

      // 刷新只为已加载的 51 页取页：压住第 1 页直到另外两页也已发出，峰值 3 由闸门决定，不靠时序快慢。
      await teacher.route(
        timeline,
        async (route) => {
          const page = Number(new URL(route.request().url()).searchParams.get('page'));
          heldCount += 1;
          if (heldCount === 3) threeHeld.resolve();
          if (page === 1) await threeHeld.promise;
          await route.continue();
        },
        { times: 5 },
      );
      const refreshed = teacher.waitForResponse((response) => {
        const url = new URL(response.url());
        return timeline(url) && url.searchParams.get('page') === '51';
      });
      await focusPage(teacher);
      await refreshed;
      assert.deepEqual(claimed, expectedPages);
      await teacher.locator('.schedule-view[aria-busy=true]').waitFor({ state: 'hidden' });
      assert.equal(peak, 3);
      await visible(detail.getByRole('heading', { name: '深页演示 1001' }));

      // 切换条件后旧查询不再补页：压住旧查询的 3 个在途请求，切换后再放行。
      const held = [];
      const received = Promise.withResolvers();
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      await teacher.route(
        timeline,
        async (route) => {
          held.push(Number(new URL(route.request().url()).searchParams.get('page')));
          if (held.length === 3) received.resolve();
          await gate;
          await route.continue();
        },
        { times: 5 },
      );
      await focusPage(teacher);
      await received.promise;
      assert.equal(held.length, 3);
      const search = teacher.getByRole('searchbox');
      await search.fill('没有这一类活动');
      const switched = teacher.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === '没有这一类活动';
      });
      await search.press('Enter');
      await teacher.waitForURL((url) => url.searchParams.get('q') === '没有这一类活动');
      await settleRender(teacher);
      try {
        await switched;
      } finally {
        release();
      }
      assert.deepEqual([...held].sort((a, b) => a - b), [1, 2, 3], '旧查询不再补页');

      // 条件切回后仍从第 1 页读起，后续加载可用。
      await teacher.goto(admin + '/schedule?' + query);
      await visible(teacher.getByText('1001 项（已显示 20）', { exact: false }));
      await teacher.locator('.schedule-more button').click();
      await visible(teacher.getByText('1001 项（已显示 40）', { exact: false }));
    });

    await t.test('日程 1-5 日程分页可重试，详情返回只补读到所选页，候选跨页可用', async (t) => {
      await student.setViewportSize({ width: 1440, height: 900 });
      const query = '?' + new URLSearchParams({ date: paged, unit: 'week', view: 'list', q: '分页演示' });
      const requested = requestedPages(t, student);
      t.after(() => db.activity.deleteMany({ where: { activity_code: { startsWith: 'TL-92' } } }));
      const failOnce = (route) => route.fulfill({ status: 503, body: '' });
      const pageOnly = (page) => (url) => timelineRequest(url) && url.searchParams.get('page') === page;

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
        await focusPage(student);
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
      await focusPage(teacher);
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
      await focusPage(teacher);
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

    await t.test('日程 1-11 并发刷新中权限收回不被普通失败掩盖', async (t) => {
      const date = shiftDay(paged, 28);
      const title = '并发失败演示';
      await dataset(t, 'TL-91', title, date);
      await student.setViewportSize({ width: 1440, height: 900 });
      const timeline = (url) =>
        url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === title;
      const pageOnly = (page) => (url) => timelineRequest(url) && url.searchParams.get('page') === page;
      const unavailable = (route) => route.fulfill({ status: 503, body: '' });
      const revoked = (route) =>
        route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'forbidden',
            message: '当前身份无权执行此操作',
            request_id: randomUUID(),
          }),
        });
      const at = web + '/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title);
      const loadTwoPages = async () => {
        await student.locator('.schedule-more button').click();
        await visible(student.getByText('41 项（已显示 40）', { exact: false }));
      };

      await student.goto(at);
      const rows = student.locator('.schedule-list li');
      const detail = student.getByRole('complementary', { name: '日程详情' });
      await visible(student.getByText('41 项（已显示 20）', { exact: false }));
      await loadTwoPages();
      await rows.first().getByRole('button').first().click();
      await visible(detail.getByRole('heading', { name: title + ' 01' }));

      // 第 2 页的权限收回不被第 1 页的普通失败掩盖：清空页集合与详情，入口回到「重新读取」。
      await student.route(pageOnly('1'), unavailable, { times: 1 });
      await student.route(pageOnly('2'), revoked, { times: 1 });
      await focusPage(student);
      await visible(student.getByText(/无权查看该日程范围/));
      assert.equal(await rows.count(), 0);
      assert.equal(await student.locator('.schedule-detail').count(), 0);
      await visible(button(student, '重新读取'));

    });

    await t.test('日程 1-12 总数与首页不变时替换中间页活动', async (t) => {
      const date = shiftDay(paged, 35);
      const title = '替换演示';
      await dataset(t, 'TL-970', title, date);
      await student.goto(web + '/schedule?' + new URLSearchParams({ date, unit: 'week', view: 'list', q: title }));
      const more = student.locator('.schedule-more button');
      await more.click();
      await visible(student.getByText('41 项（已显示 40）', { exact: false }));
      await updateScheduleActivity(db, 'TL-97021', { schedule: dailySchedule(shiftDay(date, 7)) });
      await dataset(t, 'TL-979', title + ' 移入', date, 1);
      await more.click();
      await more.waitFor({ state: 'detached' });
      const current = await Promise.all([1, 2, 3].map((n) => publicSchedulePage(student, date, title, n)));
      assert.equal(current[0].total, 41);
      const shown = await student.locator('.schedule-list .row-button').allTextContents();
      assert.deepEqual(shown.map((text) => text.trim()), current.flatMap((page) => page.items.map((r) => r.title)));
    });

    await t.test('日程 1-13 范围收缩后补读不保留已移出活动', async (t) => {
      const date = shiftDay(paged, 42);
      const title = '收缩演示';
      await dataset(t, 'TL-98', title, date);
      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(
        web + '/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title),
      );
      const rows = student.locator('.schedule-list li');
      await visible(student.getByText('41 项（已显示 20）', { exact: false }));
      assert.equal(await rows.count(), 20);

      // 删掉最靠前的 21 项：范围收缩为 20 项，「加载更多」读到空页。
      await db.activity.deleteMany({
        where: { activity_code: { startsWith: 'TL-98', lt: 'TL-9822' } },
      });
      await student.locator('.schedule-more button').click();
      await student.locator('.schedule-more').waitFor({ state: 'detached' });
      await visible(student.getByText(/^20 项/));
      assert.equal(await rows.count(), 20, '旧页集合不被当成功提交');
      assert.equal(await rows.filter({ hasText: title + ' 01' }).count(), 0, '被删的活动不出现');
      assert.equal(await rows.filter({ hasText: title + ' 22' }).count(), 1, '新结果仍完整');
      assert.equal(await rows.filter({ hasText: title + ' 41' }).count(), 1);

      // 补读路径同此：删掉的项在首屏之后，且收缩发生在首屏之后，旧第 1 页也不得被当成功提交。
      const shrink = shiftDay(paged, 43);
      const shrinkTitle = '补读收缩';
      await dataset(t, 'TL-88', shrinkTitle, shrink);
      const shrinkAt =
        web + '/schedule?date=' + shrink + '&unit=week&view=list&q=' + encodeURIComponent(shrinkTitle);
      const [target] = (await publicSchedulePage(student, shrink, shrinkTitle, 3)).items;
      // 首屏拿的是收缩前的快照，期间的删除让补读读到空页。
      const held = await holdResponse(
        student,
        (url) => url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === shrinkTitle,
      );
      await student.goto(shrinkAt + '&item=' + target.activity_id);
      await held.received;
      await db.activity.deleteMany({
        where: { activity_code: { startsWith: 'TL-88', lt: 'TL-8822' } },
      });
      await held.release();
      const shrinkDetail = student.getByRole('complementary', { name: '日程详情' });
      await visible(shrinkDetail.getByRole('heading', { name: shrinkTitle + ' 41' }));
      await visible(student.getByText(/^20 项/));
      assert.equal(await rows.count(), 20, '旧页集合不被当成功提交');
      assert.equal(await rows.filter({ hasText: shrinkTitle + ' 01' }).count(), 0, '被删的活动不出现');
      assert.equal(await rows.filter({ hasText: shrinkTitle + ' 41' }).count(), 1);
      assert.equal(await student.getByText('所选活动已移出当前日期或筛选范围').count(), 0);
    });

    await t.test('日程 1-15 刷新重试整段重读不拼接旧页', async (t) => {
      const date = shiftDay(paged, 56);
      const title = '重试重读演示';
      await dataset(t, 'TL-87', title, date);
      const at = web + '/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title);
      const timeline = (url) =>
        url.pathname === '/api/v1/timeline' && url.searchParams.get('q') === title;

      await student.setViewportSize({ width: 1440, height: 900 });
      await student.goto(at);
      const rows = student.locator('.schedule-list li');
      await visible(student.getByText('41 项（已显示 20）', { exact: false }));
      await student.locator('.schedule-more button').click();
      await visible(student.getByText('41 项（已显示 40）', { exact: false }));

      // 第 1 页换成新标题、第 2 页这一轮失败：旧页集合原样保留。
      await updateScheduleActivity(db, 'TL-8701', { title: title + ' 01 改' });
      const requested = requestedPages(t, student, timeline);
      await student.route(
        (url) => timeline(url) && url.searchParams.get('page') === '2',
        (route) => route.fulfill({ status: 503, body: '' }),
        { times: 1 },
      );
      await focusPage(student);
      await visible(student.getByText('状态待刷新，请重试', { exact: false }));
      assert.equal((await rows.first().innerText()).includes(title + ' 01 改'), false);

      // 重试从第 1 页整段重读到已加载末页，不拼接上一次显示的页。
      requested.length = 0;
      await button(student, '重试').click();
      await visible(rows.filter({ hasText: title + ' 01 改' }));
      assert.deepEqual(requested, [1, 2], '重试从第 1 页起整段重读已加载页');
      assert.match(await rows.first().innerText(), new RegExp(title + ' 01 改'));
      assert.equal(await rows.count(), 40);
    });

    await t.test('日程 1-16 跨午夜活动位于首屏之后时补读不提前退出', async (t) => {
      const date = shiftDay(paged, 63);
      const before = shiftDay(date, -1);
      const title = '深页跨午夜';
      await dataset(t, 'TL-99', title, date, 20, [{
        code: 'TL-9921', title: title + ' 跨夜',
        schedule: {
          schedule_type: 'custom', duration_start_date: before, duration_end_date: date,
          slots: [{ starts_at: atTime(before, '23:00'), ends_at: atTime(date, '02:00') }],
        },
      }]);
      await student.setViewportSize({ width: 1440, height: 900 });
      const at = web + '/schedule?date=' + date + '&unit=week&view=list&q=' + encodeURIComponent(title);

      // 跨午夜项按编码排在第 21 位，落在首屏之后。
      await student.goto(at);
      await visible(student.getByText('21 项（已显示 20）', { exact: false }));
      const [target] = (await publicSchedulePage(student, date, title, 2)).items;

      // 带选中直接进入：首屏读第 1 页后自动补读第 2 页，选中在跨午夜段上成立。
      await student.goto(at + '&item=' + target.activity_id);
      const rows = student.locator('.schedule-list li');
      const detail = student.getByRole('complementary', { name: '日程详情' });
      await visible(detail.getByRole('heading', { name: title + ' 跨夜' }));
      await visible(detail.getByText(before + ' 至 ' + date, {exact:true}));
      assert.equal(await student.getByText('所选活动已移出当前日期或筛选范围').count(), 0);
      await visible(rows.filter({ hasText: title + ' 跨夜' }));
      assert.equal(await rows.count(), 21, '补读未因开始时刻早于窗口首而提前退出');
      assert.equal(new URL(student.url()).searchParams.get('item'), target.activity_id);
      assert.equal(new URL(student.url()).searchParams.has('slot'), false);

      // 时间轴同样有这一段。
      await button(student, '时间轴').click();
      await visible(
        student.getByRole('button', { name: title + ' 跨夜 ' + before + ' 至 ' + date }),
      );
      await student.setViewportSize({ width: 390, height: 844 });
      await button(student, '返回日程').click();
      await visible(student.locator('.chart rect[aria-pressed=true]'));
      await visible(button(student, '查看活动'));
      assert.equal(new URL(student.url()).searchParams.has('slot'), false);
      await student.setViewportSize({ width: 1440, height: 900 });
    });
    await t.test('日程响应缺少范围摘要时可从当前窗口重试', async () => {
      const path = web + '/schedule?date=' + firstDate + '&unit=week&view=list';
      await student.route('**/api/v1/timeline?*', async route => {
        const response = await route.fetch();
        const headers = { ...response.headers() };
        delete headers['x-timeline-range'];
        await route.fulfill({ status: response.status(), headers, body: await response.body() });
      }, { times: 1 });
      await student.goto(path);
      const alert = student.getByRole('alert').filter({ hasText: '日程响应缺少范围摘要' });
      await visible(alert);
      await button(alert, '重新读取').click();
      await visible(student.locator('.schedule-list li').first());
      assert.equal(await alert.count(), 0);
    });
  }, ['student', 'owner', 'joined', 'teacher']);
});
