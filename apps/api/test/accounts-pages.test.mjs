import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { demoActivities } from '../scripts/demo-scenarios.mjs';
import { createScheduleDataset, seedActivities } from './timeline-fixture.mjs';
import { seedStudents } from './prepare-test-database.mjs';
import {
  withPages, login, lostTeamMessage, loginFailureMessage, link, button, accountSecurity, visible, chooseDate, pickOption, signIn, fits, focusPage, holdResponse, loseWriteResponse, requestsMatching, settleRender,
} from './page-environment.mjs';

test('账号身份、角色授权、登录与凭证办理', { timeout: 5 * 60_000 }, async t => {
  await withPages(t, async ({ password, web, admin, browser, student, owner, joined, helper, teacher, tech, db, first, firstDate }) => {
    const numbers = ['0190000001', '0190000002'];
    await seedStudents(db, numbers.map(username => ({
      username, display_name: '合成同名', password_hash: 'fixture',
    })), { grantRole: true });

    await t.test('按学号核对同名账号，核对身份过程中仅发送读取请求', async t => {
      const writes = [teacher, tech].map(page =>
        requestsMatching(t, page, r => r.url().includes('/api/v1/') && r.method() !== 'GET'));
      const staff = await db.account.findUniqueOrThrow({ where: { username: 'demo.admin' } });
      await teacher.goto(admin + '/');
      await link(teacher, '账号与角色').click();
      const input = teacher.getByLabel('学生学号');
      const card = teacher.getByRole('region', { name: '账号核对结果' });
      for (const number of numbers) {
        await input.fill(number);
        assert.equal(await card.count(), 0);
        await button(teacher, '查询账号').click();
        await visible(card.getByText(number, {exact:true}));
        await visible(card.getByRole('heading', {name:'合成同名'}));
      }
      await input.fill(numbers[0] + '9');
      await button(teacher, '查询账号').click();
      await visible(teacher.getByText('请输入完整的十位学号，保留开头的 0'));
      assert.equal(await card.count(), 0);
      await input.fill('0999999999');
      await button(teacher, '查询账号').click();
      await visible(teacher.getByText('没有找到可查看的账号，请核对学号'));
      assert.equal(await card.count(), 0);
      await teacher.goto(admin + '/manage/accounts/' + staff.id);
      await visible(teacher.getByText('没有找到可查看的账号'));
      await tech.goto(admin + '/manage/accounts/' + staff.id);
      await visible(tech.getByRole('heading', {name: staff.display_name}));
      await visible(tech.getByText('技术管理员', {exact:true}));
      await accountSecurity(tech).click();
      await button(tech, '停用账号').click();
      await visible(tech.getByText('停用账号 · ' + staff.display_name + '（' + staff.username + '）', { exact: true }));
      assert.ok(await button(tech, '确认停用').isDisabled());
      const target = await db.student.findUniqueOrThrow({ where: { student_no: numbers[1] } });
      const workspace = admin + '/manage/students/' + target.id + '/account';
      await teacher.goto(workspace);
      await visible(card.getByText(numbers[1], { exact: true }));
      const standalone = await teacher.context().newPage();
      await standalone.goto(admin + '/manage/accounts');
      await standalone.getByLabel('学生学号').fill(numbers[1]);
      await button(standalone, '查询账号').click();
      await accountSecurity(standalone).click();
      await button(standalone, '停用账号').click();
      await standalone.getByLabel('办理原因').fill('保留这份未提交的办理原因');
      const exact = '/admin/accounts/' + target.account_id;
      const allowed = standalone.waitForResponse(r => r.url().endsWith(exact));
      await focusPage(standalone);
      assert.equal((await allowed).status(), 200);
      assert.equal(await standalone.getByLabel('办理原因').inputValue(), '保留这份未提交的办理原因');
      await accountSecurity(teacher).click();
      await button(teacher, '停用账号').click();
      await teacher.getByLabel('办理原因').fill('嵌入页的未提交原因');
      await db.roleGrant.create({ data: { account_id: target.account_id, role: 'reviewer' } });
      try {
        const late = await holdResponse(teacher, '**/api/v1/admin/students/' + target.id);
        await focusPage(teacher);
        await late.received;
        try {
          await visible(teacher.getByText('没有找到可查看的账号'));
          assert.equal(await card.count(), 0);
          assert.equal(await teacher.getByLabel('办理原因').count(), 0);
        } finally { await late.release(); }
        await visible(teacher.getByText('当前身份无法办理该账号。'));
        assert.equal(await card.count(), 0);
        await teacher.reload();
        await visible(teacher.getByText('当前身份无法办理该账号。'));
        assert.equal(await link(teacher.getByRole('navigation', { name: '学生详情分区' }), '账号与角色').count(), 0);
        await focusPage(standalone);
        await visible(standalone.getByText('没有找到可查看的账号', { exact: true }));
        assert.equal(await standalone.getByLabel('办理原因').count(), 0);
        await standalone.goto(admin + '/manage/students?q=' + numbers[1]);
        const restricted = standalone.getByRole('row').filter({ hasText: numbers[1] });
        await visible(restricted);
        assert.equal(await restricted.getByRole('link', { name: /核对.*账号|修正资料/ }).count(), 0);
        await visible(link(restricted, '查看时长'));
      } finally {
        await standalone.close();
        await db.roleGrant.delete({ where: { account_id_role: { account_id: target.account_id, role: 'reviewer' } } });
      }
      assert.deepEqual(writes.flat().map(r => r.method()), []);
    });
    await t.test('洛杉矶设备按北京时间筛选和核对审计明细', async () => {
      const actor = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
      const resourceId = randomUUID();
      const record = { actor_id: actor.id, resource_type: 'student', action: 'update_student', resource_id: resourceId };
      await db.auditEvent.createMany({ data: [
        { ...record, created_at: new Date('2026-11-03T00:59:00Z'), reason: '北京上午九点之前' },
        { ...record, created_at: new Date('2026-11-03T01:00:00Z'), reason: '北京上午九点整', after: {grade:'2026'} },
        { ...record, created_at: new Date('2026-11-04T01:01:00Z'), reason: '结束窗口之后' },
      ] });
      const context = await browser.newContext({ timezoneId: 'America/Los_Angeles', ignoreHTTPSErrors: true,
        storageState: await teacher.context().storageState() });
      try {
        const audit = await context.newPage();
        await audit.goto(admin + '/manage/audit');
        assert.equal(await audit.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'America/Los_Angeles');
        await audit.getByLabel('对象 ID').fill(resourceId);
        await chooseDate(audit, '起始时间日期', '2026-11-03');
        await chooseDate(audit, '结束时间日期', '2026-11-04');
        const response = audit.waitForResponse(r => r.url().includes('/admin/audit-events?') && r.url().includes(resourceId));
        await button(audit, '查询').click();
        const result = await response, params = new URL(result.url()).searchParams;
        assert.equal(params.get('from'), '2026-11-03T01:00:00.000Z');
        assert.equal(params.get('to'), '2026-11-04T01:00:00.000Z');
        assert.equal((await result.json()).data.total, 1);
        const row = audit.getByRole('row').filter({hasText:'北京上午九点整'});
        await visible(row.getByText('更新学生档案'));
        assert.match(await row.locator('time').innerText(), /09:00/);
        await row.getByText('查看变更').click();
        await visible(row.getByText(resourceId));
        await visible(row.locator('pre').filter({hasText:'2026'}));
        await audit.reload();
        await visible(audit.getByRole('row').filter({hasText:'北京上午九点整'}));
      } finally { await context.close(); }
    });

    // 先交接和恢复主负责人，后面的凭证重置会撤销甲的全部会话。
    await t.test('交接响应丢失后以原键重试，两个旧窗口分别看到实际接任人', async () => {
      await owner.setViewportSize({ width: 1440, height: 900 });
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
        const { request } = await loseWriteResponse(owner, endpoint, 200, () => button(owner, '确认交接').click());
        const firstKey = await request.headerValue('idempotency-key');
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

      // 原负责人被移出时，已打开的名单必须包含可识别的受限记录。
      const [applicant] = await seedStudents(db, [{ username: '0000001000', display_name: '名单测试1', password_hash: 'fixture' }]);
      await db.registration.create({ data: { activity_id: first.id, student_id: applicant.id, status: 'submitted' } });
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
      const { account_id } = await db.student.findUniqueOrThrow({ where: { student_no: '0000000003' } });
      const scoped = teacher.waitForRequest(request => {
        const query = new URL(request.url()).searchParams;
        return query.get('owner_unavailable') === 'true' && query.get('owner_account_id') === account_id;
      });
      await link(teacher, '查看该账号待接管活动').click();
      await scoped;
      assert.ok(await teacher.getByLabel('仅看待接管活动').isChecked());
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
      assert.equal(new URL(teacher.url()).searchParams.get('owner_account_id'), account_id);
      await button(teacher, '清除负责人筛选').click();
      await teacher.waitForURL(url => !url.searchParams.has('owner_account_id'));
      assert.ok(await teacher.getByLabel('仅看待接管活动').isChecked());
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
      const second = await signIn(browser, web + '/mine', '0000000002', password, 390, null);
      await second.setViewportSize({ width: 390, height: 844 });
      const teams = await teacher.context().newPage();
      teams.setDefaultTimeout(8000);
      try {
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
        await login(owner, '0000000002', password);
        await link(teacher, '返回学生档案').click();
        await visible(link(teacher, '核对同学甲的账号'));
        assert.equal(await teacher.getByLabel('学号或姓名').inputValue(), '0000000002');
      } finally {
        await teacher.setViewportSize({ width: 1440, height: 900 });
        await teams.close();
        await second.context().close();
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

    await t.test('技术管理员核对后建后台账号，老师保留学生建档入口', async () => {
      await teacher.goto(admin + '/manage/accounts');
      await visible(link(teacher, '导入学生名单建档'));
      assert.equal(await teacher.getByText('创建后台账号', { exact: true }).count(), 0);
      await tech.goto(admin + '/');
      await link(tech, '账号与角色').click();
      await tech.getByText('创建后台账号', { exact: true }).click();
      await tech.getByLabel('新账号登录名').fill('faculty.demo');
      await tech.getByLabel('姓名', { exact: true }).fill('合成教师');
      await pickOption(tech, '后台角色', '老师审核员');
      await tech.getByLabel('创建原因').fill('合成验收');
      await button(tech, '核对创建信息').click();
      await visible(tech.getByRole('heading', { name: '核对后台账号' }));
      assert.equal(await db.account.count({ where: { username: 'faculty.demo' } }), 0);
      await button(tech, '确认创建').click();
      await visible(tech.getByText('已创建 faculty.demo，待发放初始凭证'));
      await pickOption(tech, '筛选角色', '老师审核员');
      await pickOption(tech, '筛选账号状态', '启用');
      await link(tech, '合成教师 · faculty.demo').click();
      await visible(tech.getByText('待发放，暂不可登录'));
      await accountSecurity(tech).click();
      await button(tech, '签发临时凭证').click();
      await button(tech, '取消').click();
      await visible(button(tech, '签发临时凭证'));
      await button(tech, '签发临时凭证').click();
      const temporary = await tech.getByLabel('临时凭证', { exact: true }).inputValue();
      await tech.getByLabel('签发原因').fill('本人已核验');
      await tech.getByLabel('我已人工核验申请人本人，并核对上述账号').check();
      await button(tech, '取消').click();
      const discard = tech.getByRole('dialog', { name: '放弃未保存的内容？' });
      await visible(discard);
      assert.ok(!(await discard.innerText()).includes(temporary));
      await button(discard, '继续编辑').click();
      assert.ok(await tech.getByLabel('我已人工核验申请人本人，并核对上述账号').isChecked());
      assert.equal(await tech.getByLabel('签发原因').inputValue(), '本人已核验');
      assert.ok(await tech.getByLabel('临时凭证', { exact: true }).inputValue() === temporary);
      await button(tech, '确认签发').click();
      await visible(tech.getByText('临时凭证已签发，首次登录须修改密码'));
      const faculty = await signIn(browser, admin, 'faculty.demo', 'F9' + randomUUID(), 1440, temporary);
      await visible(link(faculty, '账号与角色'));
      await faculty.context().close();
      await link(tech, '返回账号查询').click();
      assert.equal(new URL(tech.url()).searchParams.get('role'), 'reviewer');
      assert.equal(new URL(tech.url()).searchParams.get('status'), 'active');
      await tech.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '合成教师 · faculty.demo');
      await tech.getByLabel('登录账号', { exact: true }).fill('faculty.demo');
      await button(tech, '查询账号').click();
      await visible(tech.getByRole('heading', { name: '合成教师' }));
    });
    await t.test('管理员办理限期技术角色、收回授权，并看到最后一名长期管理员保护提示', async () => {
      await tech.goto(admin + '/manage/accounts');
      await teacher.goto(admin + '/manage/accounts');
      const lookup = async username => {
        await tech.getByLabel('登录账号', { exact: true }).fill(username);
        await button(tech, '查询账号').click();
        await pickOption(tech, '要办理的角色', '技术管理员');
      };
      await lookup('demo.teacher');
      await button(tech, '授予技术管理员角色').click();
      await visible(tech.getByText('长期授权没有到期日', { exact: false }));
      await tech.getByLabel('限期授权').check();
      await chooseDate(tech, '到期时间日期', '2099-12-31');
      await tech.getByLabel('办理原因').fill('代班期间维护账号');
      await button(tech, '保存技术管理员角色').click();
      await visible(tech.getByText('技术管理员角色已保存'));
      await button(tech, '调整有效期').click();
      assert.match(await button(tech, '到期时间日期').innerText(), /2099-12-31/);
      assert.equal(await tech.getByRole('combobox', { name: '到期时间时分' }).inputValue(), '09:00');
      await tech.getByLabel('长期授权').check();
      await button(tech, '取消').click();
      const discard = tech.getByRole('dialog', { name: '放弃未保存的内容？' });
      await visible(discard);
      await tech.keyboard.press('Escape');
      await discard.waitFor({ state: 'hidden' });
      assert.ok(await tech.getByLabel('长期授权').isChecked());
      await tech.getByLabel('限期授权').check();
      await button(tech, '取消').click();
      await visible(button(tech, '调整有效期'));
      assert.equal(await tech.getByRole('dialog').count(), 0);
      await teacher.reload();
      await visible(teacher.getByText('创建后台账号', { exact: true }));
      const teacherAccount = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
      await db.roleGrant.update({ where: { account_id_role: { account_id: teacherAccount.id, role: 'tech_admin' } },
        data: { expires_at: new Date(0) } });
      await lookup('demo.teacher');
      await visible(tech.getByText(/已到期 · /));
      await button(tech, '收回技术管理员角色').click();
      await tech.getByLabel('办理原因').fill('代班结束');
      await button(tech, '确认收回技术管理员角色').click();
      await visible(tech.getByText('技术管理员角色已收回'));
      await teacher.reload();
      await visible(teacher.getByLabel('学生学号'));
      assert.equal(await teacher.getByText('创建后台账号', { exact: true }).count(), 0);
      await lookup('demo.admin');
      await button(tech, '调整有效期').click();
      await tech.getByLabel('限期授权').check();
      await chooseDate(tech, '到期时间日期', '2099-12-31');
      await tech.getByLabel('办理原因').fill('核对长期管理员保护');
      await button(tech, '保存技术管理员角色').click();
      await visible(tech.getByRole('alert').filter({ hasText: '须保留至少一个可登录' }));
      await fits(tech);
    });
    await t.test('技术管理员停启独立账号，老师原窗口需重新登录', async () => {
      const affected = await signIn(browser, admin, 'demo.dual', password, 390);
      await tech.goto(admin + '/manage/accounts');
      await tech.getByLabel('登录账号', { exact: true }).fill('demo.dual');
      await button(tech, '查询账号').click();
      await accountSecurity(tech).click();
      await button(tech, '停用账号').click();
      await visible(tech.getByText('停用账号 · 兼任审核员（demo.dual）'));
      await tech.getByLabel('办理原因').fill('暂存的意见');
      await button(tech, '取消').click();
      await button(tech.getByRole('dialog', { name: '放弃未保存的内容？' }), '确认放弃').click();
      await visible(button(tech, '停用账号'));
      assert.ok(await button(tech, '停用账号').evaluate(el => el === document.activeElement));
      await button(tech, '停用账号').click();
      assert.equal(await tech.getByLabel('办理原因').inputValue(), '');
      await tech.getByLabel('办理原因').fill('轮岗交接');
      await button(tech, '确认停用').click();
      await visible(tech.getByText('账号已停用，所有旧会话已撤销'));
      await affected.reload();
      await visible(button(affected, '登录'));
      await accountSecurity(tech).click();
      await button(tech, '启用账号').click();
      await tech.getByLabel('办理原因').fill('恢复履职');
      await button(tech, '确认启用').click();
      await visible(tech.getByText('账号已启用'));
      await affected.reload();
      await visible(button(affected, '登录'));
      await affected.getByLabel('账号', { exact: true }).fill('demo.dual');
      await affected.getByLabel('当前密码').fill(password);
      await button(affected, '登录').click();
      await visible(button(affected, '退出登录'));
      await tech.getByLabel('登录账号', { exact: true }).fill('demo.admin');
      await button(tech, '查询账号').click();
      await accountSecurity(tech).click();
      await button(tech, '停用账号').click();
      await tech.getByLabel('办理原因').fill('核对最后一个管理员');
      await button(tech, '确认停用').click();
      await visible(tech.getByRole('alert').filter({ hasText: '须保留至少一个可登录' }));
      await affected.context().close();
    });
    await t.test('老师按身份卡授权与收回，学生原会话保留学生入口', async t => {
      const embedded = await teacher.context().newPage();
      t.after(() => embedded.close());
      await embedded.goto(admin + '/manage/students?q=0000000001');
      await link(embedded, '查看体验学生的学生详情').click();
      await link(embedded.getByRole('navigation', { name: '学生详情分区' }), '账号与角色').click();
      await accountSecurity(embedded).click();
      await button(embedded, '停用账号').click();
      await embedded.getByLabel('办理原因').fill('保留待核对的办理原因');
      const reads = [];
      embedded.on('request', r => {
        const part = new URL(r.url()).pathname.match(/^\/api\/v1\/admin\/(accounts|students)\//);
        if (part) reads.push(part[1]);
      });
      await teacher.goto(admin + '/manage/accounts');
      const input = teacher.getByLabel('学生学号');
      await input.fill('0000000001');
      await button(teacher, '查询账号').click();
      await button(teacher, '授予负责人资格').click();
      await teacher.getByLabel('办理原因').fill('不应带到下个账号');
      await input.fill('0190000002');
      await button(teacher, '查询账号').click();
      await button(teacher, '授予负责人资格').click();
      assert.equal(await teacher.getByLabel('办理原因').inputValue(), '');
      for (const width of [390, 1440]) {
        await teacher.setViewportSize({ width, height: 900 });
        await input.fill('0000000001');
        await button(teacher, '查询账号').click();
        const grant = button(teacher, '授予负责人资格');
        await visible(grant);
        const action = await grant.boundingBox();
        const security = await accountSecurity(teacher).boundingBox();
        assert.ok(action.y + action.height <= security.y);
        assert.equal(await button(teacher, '重置登录凭证').isVisible(), false);
        assert.equal(await button(teacher, '停用账号').isVisible(), false);
        await fits(teacher);
        await grant.click();
        await teacher.getByLabel('限期授权').check();
        await chooseDate(teacher, '到期时间日期', '2099-06-30');
        await teacher.getByLabel('办理原因').fill('合成志愿服务授权');
        await button(teacher, '保存负责人资格').click();
        await visible(teacher.getByText('负责人资格已保存，本次操作不会分配活动'));
        await visible(teacher.getByText(/有效至.*09:00/));
        await visible(button(teacher, '调整有效期'));
        reads.length = 0;
        const profile = embedded.waitForResponse(r => r.url().endsWith('/api/v1/me'));
        await embedded.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await profile;
        await settleRender(embedded);
        assert.deepEqual(reads.sort(), ['accounts', 'students'], '一次回到内嵌分区只核验一次账号和档案');
        await visible(button(embedded, '收回负责人资格'));
        assert.equal(await embedded.getByLabel('办理原因').inputValue(), '保留待核对的办理原因');
        await student.goto(web + '/managed');
        await visible(student.getByRole('heading', {name:'我的管理活动'}));
        const old = await holdResponse(student, '**/api/v1/me');
        await focusPage(student);
        await old.received;
        try {
          await button(teacher, '收回负责人资格').click();
          await visible(teacher.getByText(/学生身份和历史记录保留/));
          await teacher.getByLabel('办理原因').fill('合成授权结束');
          await button(teacher, '确认收回资格').click();
          await visible(teacher.getByText('已收回负责人资格，学生身份保留'));
          await focusPage(student);
          await visible(student.getByText('当前账号无活动管理权限'));
        } finally { await old.release(); }
        await settleRender(student);
        assert.equal(await student.getByRole('heading', {name:'我的管理活动'}).count(), 0, '较早的身份响应不能恢复被收回的入口');
        await focusPage(embedded);
        await visible(button(embedded, '授予负责人资格'));
      }
      await student.reload();
      await visible(student.getByText('当前账号无活动管理权限'));
      await student.goto(web + '/mine');
      await visible(button(student, '退出登录'));
    });

    await t.test('会话到期后在原表单重试，兼任负责人保留管理入口', async () => {
      const ctx = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 900 },
      });
      try {
        const page = await ctx.newPage();
        page.setDefaultTimeout(12000);
        await page.goto(web);
        await page.getByLabel('账号', { exact: true }).fill('demo.dual');
        await page.getByLabel('当前密码').fill(password);
        await ctx.clearCookies();
        await button(page, '登录').click();
        await visible(page.getByText('登录页面已过期，会话已更新，请再次登录'));
        await page.getByLabel('当前密码').fill('wrong-password');
        await button(page, '登录').click();
        await visible(page.getByText(loginFailureMessage, { exact: true }));
        await page.getByLabel('当前密码').fill(password);
        await button(page, '登录').click();
        await visible(button(page, '退出登录'));
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await visible(link(page, width === 390 ? '管理' : '我的管理活动'));
          for (const label of ['我的参与', '通知', '我的'])
            assert.equal(await link(page, label).count(), 0);
        }
        await link(page, '管理').click();
        await visible(page.getByRole('heading', {name:'我的管理活动'}));
        await link(page, '活动发现').click();
        await link(page, demoActivities.open.title).click();
        assert.equal(await page.locator('a[href^="/registrations"]').count(), 0);
        assert.equal(await button(page, '申请报名').isEnabled(), false);
        await page.goto(web + '/registrations');
        await visible(page.getByRole('alert').filter({ hasText: '当前账号无学生个人页面权限' }));
      } finally {
        await ctx.close();
      }
    });

    await t.test('老师核对姓名学号并确认本人后重置，负责人旧窗口退出', async () => {
      await teacher.goto(admin + '/manage/accounts');
      await teacher.getByLabel('学生学号').fill('0000000002');
      await button(teacher, '查询账号').click();
      await accountSecurity(teacher).click();
      await button(teacher, '重置登录凭证').click();
      await visible(teacher.getByText('重置登录凭证 · 同学甲（0000000002）'));
      const confirmed = teacher.getByLabel('我已人工核验申请人本人，并核对上述账号');
      await teacher.getByLabel('重置原因').fill('本人申请重置');
      assert.equal(await button(teacher, '确认重置').isDisabled(), true);
      await confirmed.check();
      await button(teacher, '确认重置').click();
      await visible(teacher.getByText('旧凭证和登录会话已失效，新凭证待发放'));
      await visible(teacher.getByText('待发放，暂不可登录'));
      await owner.reload();
      await visible(button(owner, '登录'));
      await owner.getByLabel('账号', { exact: true }).fill('0000000002');
      await owner.getByLabel('当前密码').fill(password);
      await button(owner, '登录').click();
      await visible(owner.getByText(loginFailureMessage, { exact: true }));
    });
    await t.test('同一账号连续轮换会话后，较早的身份核验不能覆盖已恢复的会话', async t => {
      const ledger = await student.context().newPage();
      t.after(() => ledger.close());
      await ledger.goto(web + '/mine/hours');
      await visible(button(ledger, '导出筛选结果'));
      await student.goto(web + '/mine/settings');
      const rotate = async (current, next) => {
        await student.getByLabel('原密码').fill(current);
        await student.getByLabel('新密码').fill(next);
        await button(student, '保存新密码').click();
        await visible(student.getByRole('status').filter({ hasText: '密码已更改' }));
      };
      const writes = [];
      const exporting = req => req.method() === 'POST' && req.url().endsWith('/exports');
      ledger.on('request', req => { if (exporting(req)) writes.push(req.headers()['idempotency-key']); });
      const submit = async status => {
        const response = ledger.waitForResponse(r => exporting(r.request()));
        await button(ledger, '导出筛选结果').click();
        const result = await response;
        if (result.status() === 403) assert.equal((await result.json()).details[0].field, 'csrf_token');
        assert.equal(result.status(), status);
      };
      const interim = 'T2' + randomUUID();
      await rotate(password, interim);
      const old = await holdResponse(ledger, '**/api/v1/me');
      await submit(403);
      await old.received;
      try {
        // 留在同一标签页，重新进入时长页发起第二次核验。
        await link(ledger, '返回我的').click();
        await link(ledger, '我的时长').click();
        await rotate(interim, password);
        await submit(403);
        await visible(ledger.getByText(/会话已更新，请核对导出范围/));
      } finally { await old.release(); }
      await settleRender(ledger);
      assert.equal(writes.length, 2, '会话恢复不能自动重放导出');
      await submit(202);
      assert.equal(writes.length, 3);
      assert.ok(writes[1] && writes[1] === writes[2], '用户复核后重试沿用幂等键');
    });
    await t.test('从我的账号管理核验原密码，沿用密码规则并轮换会话', async () => {
      const username = '0000000004', replacement = 'A9' + randomUUID().slice(0, 6);
      await helper.goto(web);
      await link(helper, '我的').click();
      await link(helper, '账号管理').click();
      const current = helper.getByLabel('原密码'), next = helper.getByLabel('新密码');
      const save = button(helper, '保存新密码');
      await current.fill('填写错误的原密码');
      await next.fill(replacement);
      await save.click();
      await visible(helper.getByRole('alert').filter({ hasText: '当前密码不正确' }));
      await current.fill(password);
      for (const weak of ['abc1234', 'abcdefgh', '12345678']) {
        await next.fill(weak);
        const response = helper.waitForResponse(r => r.url().endsWith('/auth/change-password'));
        await save.click();
        assert.equal((await response).status(), 422);
      }
      const oldSession = await signIn(browser, web, username, password, 1440, null);
      const draft = await helper.context().newPage(), appeal = await helper.context().newPage();
      await draft.goto(web + '/managed/new');
      await draft.getByLabel('活动标题', {exact:true}).fill('轮换凭据后保留标题');
      await appeal.goto(web + '/mine/feedback?new=1');
      await appeal.getByLabel('服务活动', {exact:true}).selectOption(first.id);
      await appeal.getByLabel('服务日期').fill('2026-01-02');
      await appeal.getByLabel('情况说明').fill('轮换凭据后保留反馈');
      const ledger = await helper.context().newPage();
      await ledger.goto(web + '/mine/hours');
      await visible(button(ledger, '导出筛选结果'));
      try {
        await next.fill(replacement);
        let csrfReads = 0;
        const trackCsrf = request => { if (request.url().endsWith('/auth/csrf')) csrfReads++; };
        helper.on('request', trackCsrf);
        await save.click();
        await visible(helper.getByRole('status').filter({ hasText: '密码已更改' }));
        helper.off('request', trackCsrf);
        assert.equal(csrfReads, 0);
        assert.equal(await current.inputValue(), '');
        assert.equal(await next.inputValue(), '');
        for (const [tab, action, field, value, endpoint, status = 201] of [
          [draft, '保存草稿', '活动标题', '轮换凭据后保留标题', '/organizer/activities'],
          [appeal, '提交反馈', '情况说明', '轮换凭据后保留反馈', '/me/appeals'],
          [ledger, '导出筛选结果', null, null, '/exports', 202],
        ]) {
          const writes = [];
          tab.on('request', req => { if (req.method() === 'POST' && req.url().endsWith(endpoint)) writes.push(req); });
          const response = tab.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(endpoint));
          await button(tab, action).click();
          const rejected = await response;
          assert.equal(rejected.status(), 403);
          assert.equal((await rejected.json()).details[0].field, 'csrf_token');
          await visible(tab.getByText(field ? /会话已更新，填写内容已保留/ : /会话已更新，请核对导出范围/));
          if (field) assert.equal(await tab.getByLabel(field, {exact:true}).inputValue(), value);
          assert.equal(writes.length, 1);
          const saved = tab.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(endpoint));
          await button(tab, action).click();
          assert.equal((await saved).status(), status);
          assert.equal(writes.length, 2);
        }
        await oldSession.reload();
        await visible(button(oldSession, '登录'));
        const logout = helper.waitForResponse(response => response.url().endsWith('/auth/logout'));
        await button(helper, '退出登录').click();
        assert.equal((await logout).status(), 200);
        await helper.getByLabel('账号', { exact: true }).fill(username);
        await helper.getByLabel('当前密码').fill(password);
        await button(helper, '登录').click();
        await visible(helper.getByText(loginFailureMessage, { exact: true }));
        await helper.getByLabel('当前密码').fill(replacement);
        await button(helper, '登录').click();
        await visible(helper.getByRole('heading', { name: '账号管理' }));
      } finally { await Promise.all([oldSession.context().close(), draft.close(), appeal.close(), ledger.close()]); }
    });
    await t.test('审核员在末页办理后保留回执，重读成功才继续待审首页下一条', async () => {
      const sample = await db.activityReview.findFirstOrThrow({ where: { status: 'pending' }, include: { reviewed_snapshot: true } });
      const existing = await db.activityReview.count({ where: { status: 'pending' } });
      const activities = await seedActivities(db, Array.from({ length: 21 - existing }, (_, i) => ({
        code: 'AUDIT-PAGE-' + i, ownerId: sample.submitted_by, status: 'pending_review',
        content: { ...sample.reviewed_snapshot.content, title: '审核分页活动' + i },
      })));
      await db.activityReview.createMany({ data: activities.map(({ id }, i) => ({
        activity_id: id, revision: 1, submitted_by: sample.submitted_by, created_at: new Date(Date.UTC(2000, 0, 1 + i)),
      })) });
      await teacher.goto(admin);
      await link(teacher, '活动审核 待审 21 项').click();
      await teacher.waitForURL('**/reviews?status=pending');
      const anchor = teacher.locator('.record-list-pane .entry-list a').nth(17);
      await anchor.focus();
      const scroll = await teacher.evaluate(() => scrollY);
      await anchor.press('Enter');
      await visible(button(teacher, '批准发布'));
      assert.equal(new URL(teacher.url()).searchParams.get('status'), 'pending');
      await link(teacher, '返回审核队列').click();
      await visible(anchor);
      assert.equal(new URL(teacher.url()).searchParams.get('status'), 'pending');
      assert.ok(await anchor.evaluate(row => row === document.activeElement));
      assert.ok(Math.abs(await teacher.evaluate(() => scrollY) - scroll) < 2);
      await button(teacher, '下一页').click();
      await teacher.getByRole('link', { name: /审核分页活动0 · 版本/ }).click();
      await teacher.getByLabel('审核意见（驳回必填）').fill('退回补充资料');
      const first = teacher.url();
      const next = button(teacher, '查看下一条待办');
      await button(teacher, '驳回').click();
      await visible(teacher.getByRole('status').filter({ hasText: '已驳回' }));
      assert.equal(teacher.url(), first);
      assert.equal(await button(teacher, '批准发布').count(), 0);
      await teacher.route(url => url.pathname.endsWith('/activity-reviews/summaries'), route => route.abort(), { times: 1 });
      await next.click();
      await visible(teacher.getByRole('alert').filter({ hasText: '可重新读取队列' }));
      assert.equal(teacher.url(), first);
      await next.click();
      await teacher.waitForURL(url => url.pathname.startsWith('/reviews/') && !url.searchParams.has('page'));
      assert.equal(new URL(teacher.url()).searchParams.get('status'), 'pending');
      await teacher.locator('.record-list-pane .entry-list a').nth(19).waitFor();
      assert.equal(await teacher.locator('.record-list-pane .entry-list a').count(), 20);
      assert.equal(await db.activityReview.count({ where: { status: 'pending' } }), 20);
      assert.equal(await teacher.getByLabel('审核意见（驳回必填）').inputValue(), '');
      await teacher.getByLabel('审核意见（驳回必填）').fill('第二条单独核对');
      await button(teacher, '驳回').click();
      await visible(teacher.getByRole('status').filter({ hasText: '已驳回' }));
      await link(teacher, '返回审核队列').click();
      await teacher.waitForURL(url => url.pathname === '/reviews' && !url.searchParams.has('page'));
      await visible(teacher.locator('.record-list-pane .entry-list a').nth(18));
      assert.equal(await db.activityReview.count({ where: { status: 'pending' } }), 19);
    });
    await t.test('账号办理遇到同人会话轮换保留意见并手动重试，目标失权清空表单', async () => {
      // 两个标签共用会话 Cookie，各自持有页面启动时取到的写令牌。
      const otherTab = await teacher.context().newPage();
      const forms = [
        { open: '授予负责人资格', save: '保存负责人资格', reason: '办理原因', target: numbers[0], suffix: '/roles' },
        { open: '停用账号', save: '确认停用', reason: '办理原因', target: numbers[1], suffix: '/students/' },
        { open: '重置登录凭证', save: '确认重置', reason: '重置原因', target: numbers[0], suffix: '/password-reset' },
      ];
      let current = password;
      try {
        await otherTab.goto(admin);
        for (const form of forms) {
          if (form.open === '停用账号') {
            await teacher.goto(admin + '/manage/students?q=' + form.target);
            await link(teacher, '查看合成同名的学生详情').click();
            await link(teacher.getByRole('navigation', { name: '学生详情分区' }), '账号与角色').click();
          } else {
            await teacher.goto(admin + '/manage/accounts');
            await teacher.getByLabel('学生学号').fill(form.target);
            await button(teacher, '查询账号').click();
          }
          if (form.reason === '重置原因' || form.open === '停用账号') await accountSecurity(teacher).click();
          await button(teacher, form.open).click();
          if (form.reason === '重置原因') await teacher.getByLabel('我已人工核验申请人本人，并核对上述账号').check();
          const reason = teacher.getByLabel(form.reason), input = '核对并' + form.open;
          await reason.fill(input);
          const csrf = await otherTab.request.get(admin + '/api/v1/auth/csrf');
          const next = 'T8' + randomUUID();
          const change = await otherTab.request.post(admin + '/api/v1/auth/change-password', {
            headers: { 'X-CSRF-Token': (await csrf.json()).data.csrf_token },
            data: { current_password: current, new_password: next },
          });
          assert.equal(change.status(), 200);
          current = next;
          const interrupted = form.open === '停用账号';
          if (interrupted) await teacher.route('**/api/v1/auth/csrf', route => route.abort(), { times: 1 });
          const matches = r => r.method() !== 'GET' && new URL(r.url()).pathname.includes(form.suffix);
          const attempts = [];
          const observe = r => { if (matches(r)) attempts.push(r.headers()['idempotency-key']); };
          teacher.on('request', observe);
          try {
            const stale = teacher.waitForResponse(r => matches(r.request()));
            await button(teacher, form.save).click();
            const refused = await stale;
            assert.equal(refused.status(), 403);
            assert.ok((await refused.json()).details.some(d => d.field === 'csrf_token'));
            if (interrupted) {
              await visible(teacher.getByRole('alert').filter({ hasText: '暂时无法核验会话' }));
              assert.equal(await teacher.locator('.identity-card[inert]').count(), 1);
              await button(teacher, '重新核对账号').click();
            }
            await visible(teacher.getByText('会话已恢复，请核对后重新提交', { exact: true }));
            assert.equal(await reason.inputValue(), input);
            assert.equal(attempts.length, 1);
            const manual = teacher.waitForResponse(r => matches(r.request()));
            await button(teacher, form.save).click();
            assert.equal((await manual).ok(), true);
            assert.ok(attempts[0]);
            assert.deepEqual(attempts, [attempts[0], attempts[0]]);
            if (form.open === '停用账号') {
              await visible(teacher.getByText('学生账号已停用，所有旧会话已撤销'));
              assert.equal(await teacher.getByText(form.target + ' · 账号停用', { exact: true }).count(), 1,
                '内嵌账号操作成功时同步学生页头');
            }
          } finally { teacher.off('request', observe); }
        }
      } finally { await otherTab.close(); }
      await teacher.goto(admin + '/manage/accounts');
      await teacher.getByLabel('学生学号').fill(numbers[0]);
      await button(teacher, '查询账号').click();
      await button(teacher, '收回负责人资格').click();
      await teacher.getByLabel('办理原因').fill('此次办理已失去权限');
      const target = await db.account.findUniqueOrThrow({ where: { username: numbers[0] } });
      await db.roleGrant.create({ data: { account_id: target.id, role: 'reviewer' } });
      try {
        await button(teacher, '确认收回资格').click();
        await visible(teacher.getByText('没有找到可查看的账号', { exact: true }));
        assert.equal(await teacher.getByLabel('办理原因').count(), 0);
      } finally {
        await db.roleGrant.delete({ where: { account_id_role: { account_id: target.id, role: 'reviewer' } } });
      }
    });
  }, ['student', 'owner', 'joined', 'helper', 'teacher', 'tech']);
});
