import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { NoticeWorker } from '../dist/notices/notice.worker.js';
import { button, capture, chooseDate, fits, focusPage, holdResponse, link, pickOption, settleRender, visible as shown } from './page-environment.mjs';
import { approvedBatch, ledgerActivity, ledgerDay, ledgerWorkbook, seedApprovedHours } from './hour-ledger-fixture.mjs';

const text = (page, value) => page.getByText(value, { exact: typeof value === 'string' });

async function tab(page, name) {
  const nav = page.getByRole('navigation', { name: '活动工作区' });
  await link(nav, name).click();
}

async function sendWorkbook(page, name, bytes) {
  await page.getByLabel('工作簿', { exact: true }).setInputFiles({
    name, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: bytes,
  });
  await button(page, '上传并预览').click();
  await shown(text(page, '校验完成'));
  await button(page, '提交审核').click();
  await shown(text(page, '批次已提交审核'));
}

// 以契约响应驱动现有页面，验证请求范围、状态和下载动作。
async function checkExportButton(page, expected, workbook, labels = { create: '导出筛选结果', download: '下载时长文件' }) {
  const collection = '/api/v1/exports', id = randomUUID(), path = collection + '/' + id;
  const routeMatch = (url) => [collection, path, path + '/download'].includes(url.pathname);
  const expiry = new Date(Date.now() + 86400000).toISOString();
  let body, polls = 0, expired = false;
  const handler = async (route) => {
    const request = route.request(), pathname = new URL(request.url()).pathname;
    const request_id = randomUUID();
    if (pathname === collection && request.method() === 'POST') {
      body = request.postDataJSON();
      return route.fulfill({ status: 202, json: { request_id, data: { id, version: 1, status: 'pending' } } });
    }
    if (pathname === path) {
      polls++;
      return route.fulfill({ json: { request_id,
        data: { id, version: expired ? 3 : 2, status: expired ? 'expired' : 'ready', expires_at: expiry } } });
    }
    if (workbook && !expired) return route.fulfill({
      contentType: 'application/octet-stream',
      headers: { 'Content-Disposition': 'attachment; filename="ledger-check.xlsx"' },
      body: workbook,
    });
    return route.fulfill({
      status: expired ? 409 : 403,
      json: { request_id, code: expired ? 'invalid_state' : 'forbidden',
        message: expired ? '文件已过期' : '当前身份无权领取此文件' },
    });
  };
  await page.route(routeMatch, handler);
  try {
    const create = button(page, labels.create), download = button(page, labels.download);
    await create.click();
    await shown(text(page, '正在生成文件…'));
    assert.equal(await create.isDisabled(), true);
    await shown(download);
    assert.deepEqual(body, expected);
    assert.equal(polls, 1);
    if (workbook) {
      const received = page.waitForEvent('download');
      await download.click();
      const file = await received;
      assert.equal(file.suggestedFilename(), 'ledger-check.xlsx');
      assert.deepEqual(await readFile(await file.path()), workbook);
      expired = true;
      await download.click();
      await shown(text(page, '文件已过期，请重新导出'));
    } else {
      await download.click();
      await shown(text(page, '当前身份无权领取此文件'));
    }
    assert.equal(await download.count(), 0);
  } finally {
    await page.unroute(routeMatch, handler);
  }
}

export async function checkLedgerPages({ db, web, admin, owner, teacher, student, helper: secondStudent, api }, students) {
  const worker = api.get(NoticeWorker);
  const [a, manager, , b] = await db.student.findMany({ include: { account: true }, orderBy: { student_no: 'asc' }, take: 4 });
  const title = '时长账务验收活动', activity = await ledgerActivity(db, manager.account_id, title);
  const day = ledgerDay(3), file = '查账演示.xlsx';
  for (const page of [owner, teacher]) await page.setViewportSize({ width: 1440, height: 900 });
  for (const page of [student, secondStudent]) await page.setViewportSize({ width: 390, height: 844 });

  await owner.goto(web + '/managed');
  await link(owner, title).click();
  await tab(owner, '时长管理');
  await sendWorkbook(owner, file, ledgerWorkbook(activity, [{ student: a, day }]));
  const rejectedPath = new URL(owner.url()).pathname;
  for (const page of [student, secondStudent]) {
    await page.goto(web + '/mine');
    await link(page, '我的时长').click();
    await shown(text(page, '0.0 小时'));
  }

  await teacher.goto(admin);
  await link(teacher, '时长审核 待审 1 项').click();
  await link(teacher, /查账演示\.xlsx/).click();
  await shown(text(teacher, '全批 1 行 · 预计差额 +2.0 小时'));
  await shown(teacher.getByRole('cell', { name: new RegExp(a.account.display_name) }));
  await teacher.getByLabel('整批意见').fill('请修正原文件后重新送审');
  await button(teacher, '驳回整批').click();
  await shown(text(teacher, '批次已驳回'));
  await owner.reload();
  await button(owner, '修正后重传').click();
  await sendWorkbook(owner, '修正查账演示.xlsx', ledgerWorkbook(activity, [{ student: a, day }]));
  const batchPath = new URL(owner.url()).pathname;
  assert.notEqual(batchPath, rejectedPath);
  assert.equal(new URL(await link(owner, '查看修正前批次').getAttribute('href'), web).pathname, rejectedPath);
  await teacher.setViewportSize({ width: 390, height: 844 });
  await button(teacher, '查看下一条待办').click();
  await shown(link(teacher, /下载原工作簿 · 修正查账演示/));
  assert.equal(await teacher.getByLabel('整批意见').inputValue(), '');
  assert.equal(new URL(teacher.url()).searchParams.get('status'), 'pending_review');
  await fits(teacher);
  await teacher.setViewportSize({ width: 1440, height: 900 });
  const decide = request => request.method() === 'POST' && request.url().includes('/admin/hour-imports/');
  const original = teacher.waitForRequest(decide);
  await teacher.route('**/admin/hour-imports/*/decision', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await button(teacher, '批准整批').click();
  await shown(text(teacher, /结果尚未确认/));
  const retry = teacher.waitForRequest(decide);
  await button(teacher, '批准整批').click();
  assert.equal((await original).headers()['idempotency-key'], (await retry).headers()['idempotency-key']);
  await shown(text(teacher, '批次已批准，正式时长已更新'));
  await button(teacher, '查看下一条待办').click();
  await shown(text(teacher, '当前条件下没有时长批次'));
  await owner.reload();
  await shown(text(owner, '已批准'));
  assert.equal(new URL(owner.url()).pathname, batchPath);
  await tab(owner, '时长台账');
  await shown(text(owner, '筛选范围内累计 2.0 小时'));

  await focusPage(student);
  await shown(text(student, '筛选范围内累计 2.0 小时'));
  const row = student.getByRole('row').filter({ hasText: title });
  await row.getByText('获批安排 v1').click();
  await shown(row.getByText(/入账批次/));
  await fits(student);
  await capture(student, 'hour-ledger-mobile');
  await worker.drain();
  await link(student, '通知').click();
  await text(student, title + '时长审核结果').click();
  await link(student, '查看本次时长记录').click();
  await shown(text(student, '本次通知关联的台账记录'));
  await shown(text(student, '筛选范围内累计 2.0 小时'));
  await secondStudent.reload();
  await shown(text(secondStudent, '0.0 小时'));

  await link(student, '返回我的').click();
  await link(student.getByRole('main'), '我的参与').click();
  const entry = student.getByRole('article').filter({ hasText: title });
  await shown(text(entry, '无报名记录'));
  await shown(text(entry, '已确认 2.0 小时'));
  const notices = await holdResponse(student, url =>
    url.pathname.endsWith('/me/notices') && url.searchParams.get('activity_id') === activity.id, { status: 503 });
  try {
    await button(entry, '查看参与').click();
    await notices.received;
    await shown(text(entry, '正在读取通知…'));
    await shown(link(entry, '查看本活动时长'));
  } finally { await notices.release(); }
  await button(entry, '重读通知').click();
  await shown(text(entry, title + '时长审核结果'));
  for (const label of ['查看本活动通知', '查看本活动时长', '活动记录与反馈'])
    assert.equal(new URL(await link(entry, label).getAttribute('href'), web).searchParams.get('activity_id'), activity.id);
  await fits(student);
  await link(entry, '查看本活动时长').click();
  await shown(text(student, '仅看本活动时长'));
  await shown(text(student, '筛选范围内累计 2.0 小时'));
  assert.equal(await button(student, '导出筛选结果').count(), 0);
  await link(student, '本人记录与反馈').click();
  await shown(text(student, '本次活动记录'));
  await shown(text(student, '当前没有反馈'));
  assert.equal(await text(student, '个人违规记录').count(), 0);
  await link(student, '提交漏记反馈').click();
  await shown(text(student, title + ' · ' + activity.activity_code));
  await button(student, '取消').click();
  await link(student, '查看我的时长').click();
  await link(student, '查看完整台账').click();
  await shown(button(student, '导出筛选结果'));
  await link(student, '反馈这笔时长').click();
  await student.getByLabel('情况说明').fill('这笔 2.0 小时并非本人服务，请复核。');
  const discardFeedback = student.getByRole('dialog', { name: '放弃未保存的内容？' });
  for (const leave of [link(student, '返回我的'), link(student, '通知'), button(student, '取消')]) {
    await leave.click();
    await button(discardFeedback, '继续编辑').click();
  }
  assert.equal(await student.getByLabel('情况说明').inputValue(), '这笔 2.0 小时并非本人服务，请复核。');
  const pending = await holdResponse(student, '**/api/v1/me/appeals');
  await button(student, '提交反馈').click();
  await pending.received;
  await button(student, '返回反馈列表').click();
  const pendingLeave = student.getByRole('dialog', { name: '正在提交，确定离开？' });
  await shown(pendingLeave.getByText(/离开后仍可能提交成功/));
  await button(pendingLeave, '确认离开').click();
  const feedback = link(student, /错账反馈 · 时长账务验收活动/);
  await shown(feedback);
  await pending.release();
  await settleRender(student);
  assert.equal(new URL(student.url()).pathname, '/mine/feedback');
  await feedback.click();
  const wrongPath = new URL(student.url()).pathname;

  await link(secondStudent, '本人记录与反馈').click();
  await link(secondStudent, '提交漏记反馈').click();
  await secondStudent.getByLabel('搜索服务活动').fill(title);
  await button(secondStudent, '搜索服务活动').click();
  await secondStudent.getByLabel('服务活动', { exact: true }).selectOption(activity.id);
  await secondStudent.getByLabel('服务日期', { exact: true }).fill(day);
  await secondStudent.getByLabel('申报时长（小时，选填）').fill('2.0');
  await secondStudent.getByLabel('情况说明').fill('当天未报名，现场协助归档 2.0 小时。');
  await button(secondStudent, '提交反馈').click();
  await shown(text(secondStudent, '反馈已提交'));
  const missingPath = new URL(secondStudent.url()).pathname;
  await link(secondStudent, '我的参与').click();
  const claimed = secondStudent.getByRole('article').filter({ hasText: title });
  await shown(text(claimed, '无报名记录'));
  await button(claimed, '查看参与').click();
  await shown(text(claimed, '0 条活动记录 · 1 条反馈'));
  await link(claimed, '活动记录与反馈').click();
  await link(secondStudent, /漏记反馈 · 时长账务验收活动/).click();
  assert.equal(new URL(secondStudent.url()).pathname, missingPath);
  assert.equal(new URL(secondStudent.url()).searchParams.get('activity_id'), activity.id);

  async function submitRepair() {
    await tab(owner, '时长反馈');
    await link(owner, /错账反馈 · 时长账务验收活动/).click();
    await link(owner, '新建关联修复组').click();
    await owner.getByLabel('源时长记录').locator('option').filter({ hasText: a.account.display_name }).waitFor({ state: 'attached' });
    await owner.getByLabel('目标学号').fill(b.student_no);
    await owner.getByLabel('目标姓名').fill(b.account.display_name);
    await owner.getByLabel('该笔修复原因').fill('报名表位置错位，归档后复核身份');
    await button(owner, '加入修复组').click();
    await shown(text(owner, '已添加 1 / 100 对'));
    await owner.getByLabel('整组修复原因').fill('按当日签到与归档登记核对');
    await button(owner, '提交修复组审核').click();
    await shown(text(owner, '修复组已提交审核'));
    return new URL(owner.url()).pathname.split('/').at(-1);
  }
  const withdrawnId = await submitRepair();
  const withdraw = owner.getByRole('dialog', { name: '撤回修复组' });
  await button(owner, '撤回修复组').click();
  await button(withdraw, '取消').click();
  assert.equal((await db.hourCorrectionGroup.findUniqueOrThrow({ where: { id: withdrawnId } })).status, 'pending_review');
  await button(owner, '撤回修复组').click();
  await withdraw.getByLabel('撤回原因').fill('重新核对源账和目标');
  await button(withdraw, '确认撤回修复组').click();
  await shown(text(owner, '修复组已撤回'));
  const groupId = await submitRepair();
  for (const [page, total] of [[student, '2.0'], [secondStudent, '0.0']]) {
    await page.goto(web + '/mine/hours');
    await shown(text(page, '筛选范围内累计 ' + total + ' 小时'));
  }

  await link(teacher, '错账修复').click();
  await link(teacher, new RegExp(groupId.slice(0, 8))).click();
  await shown(text(teacher, /目标账/));
  await button(teacher, '批准整组').click();
  await shown(text(teacher, '修复组已批准，源账与目标账已同步更新'));
  await capture(teacher, 'hour-correction-group');
  for (const [page, total] of [[student, '0.0'], [secondStudent, '2.0']]) {
    await page.reload();
    await shown(text(page, '筛选范围内累计 ' + total + ' 小时'));
  }
  await student.getByLabel('包含更正与撤销历史').check();
  await button(student, '查询时长').click();
  await shown(text(student, '已撤销'));
  assert.equal(await text(student, b.account.display_name).count(), 0);
  await link(teacher, '学生档案').click();
  const profile = teacher.getByRole('row').filter({ hasText: a.student_no });
  await link(profile, '查看时长').click();
  await shown(text(teacher, '0.0 小时'));
  const ledgerRead = () => teacher.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/admin/students/' + a.id + '/hours');
  await Promise.all([ledgerRead(), button(teacher, '查询时长').click()]);
  const checking = await holdResponse(teacher, '**/api/v1/admin/students/' + a.id);
  try {
    const profileRead = teacher.waitForResponse(r => r.url().endsWith('/api/v1/me'));
    await Promise.all([checking.received, profileRead, ledgerRead(),
      focusPage(teacher)]);
    await settleRender(teacher);
    assert.ok(await button(teacher, '导出筛选结果').isDisabled(), '学生档案复核中须暂停导出');
  } finally { await checking.release(); }

  await tab(owner, '时长台账');
  const filterInput = { from_date: day, to_date: day, include_history: true };
  for (const page of [owner, teacher]) {
    const url = new URL(page.url());
    url.search = new URLSearchParams(filterInput).toString();
    await page.goto(url.href);
  }
  await Promise.all([
    checkExportButton(owner, { type: 'activity_hours', activity_id: activity.id, ...filterInput },
      ledgerWorkbook(activity, [{ student: b, day }]), { create: '导出全部明细', download: '下载全部明细' }),
    checkExportButton(secondStudent, { type: 'my_hours', include_history: false }),
    checkExportButton(teacher, { type: 'admin_student_hours', student_id: a.id, ...filterInput }),
  ]);

  // 跨两页勾选学生，导出所选学生汇总
  const batch = await approvedBatch(db, activity.id, manager.account_id);
  await db.hourRecord.createMany({ data: students.map(({ id }) => ({
    student_id: id, batch_id: batch.id, activity_id: activity.id, service_date: new Date(day),
    hours: '1.0', version: 1, status: 'current', origin_schedule_revision: 1,
    misconduct_reported: 'none', misconduct_version: 0,
  })) });
  await owner.reload();
  await shown(text(owner, /筛选范围内累计/));
  await owner.getByLabel(/^选择学生 /).first().check();
  await shown(text(owner, /已选 1 名学生/));
  await button(owner, '下一页').click();
  await owner.getByRole('navigation', { name: '分页' }).getByText(/^第\s*2\s*\//).waitFor();
  await owner.getByRole('checkbox', { name: /^选择学生 /, checked: false }).first().check();
  await shown(text(owner, /已选 2 名学生/));
  const summaryRequest = owner.waitForRequest((request) =>
    request.method() === 'POST' && request.url().endsWith('/api/v1/exports'));
  await button(owner, '导出所选学生汇总').click();
  const summaryBody = (await summaryRequest).postDataJSON();
  assert.equal(summaryBody.type, 'activity_hours');
  assert.equal(summaryBody.activity_id, activity.id);
  assert.equal(summaryBody.student_ids.length, 2);
  assert.equal(summaryBody.from_date, day);
  assert.equal(summaryBody.to_date, day);
  await shown(button(owner, '下载所选学生汇总'));
  // 汇总只按日期和已选学生统计有效记录，历史开关只影响明细。
  const history = owner.getByLabel('包含更正与撤销历史');
  await history.uncheck();
  const detail = button(owner, '导出全部明细'), summary = button(owner, '下载所选学生汇总');
  assert.ok(await detail.isDisabled());
  assert.ok(await summary.isEnabled(), '历史选项不改变有效时长汇总');
  await button(owner, '清除起始日期').click();
  assert.ok(await button(owner, '导出所选学生汇总').isDisabled());
  assert.ok(await summary.isDisabled());
  await button(owner, '上一页').click();
  await owner.getByRole('navigation', { name: '分页' }).getByText(/^第\s*1\s*\//).waitFor();
  assert.equal(await history.isChecked(), false, '翻页须保留尚未查询的历史选项');
  assert.ok(await summary.isDisabled(), '翻页后仍有未应用的日期，不能下载原范围的汇总');
  await chooseDate(owner, '起始日期', day);
  await history.check();
  const summaryDownload = owner.waitForEvent('download');
  await button(owner, '下载所选学生汇总').click();
  assert.match((await summaryDownload).suggestedFilename(), /活动时长汇总/);

  const feedbackPath = wrongPath.split('/').at(-1);
  await teacher.goto(admin + '/manage/appeals/' + feedbackPath);
  // 接单已入库但响应迟到，A → B → A 后不能重置本次核对的草稿或恢复旧回执。
  const accepted = await holdResponse(teacher, '**/admin/appeals/' + feedbackPath + '/decision');
  const note = teacher.getByLabel('处理意见');
  try {
    await note.fill('先受理核查');
    await button(teacher, '受理反馈').click();
    await accepted.received;
    await link(teacher, /漏记反馈 · 时长账务验收活动/).click();
    assert.equal(await note.inputValue(), '');
    await link(teacher, /错账反馈 · 时长账务验收活动/).click();
    await shown(teacher.locator('.record-detail-pane').getByText('处理中', { exact: true }));
    await note.fill('撤权后清除的审核意见');
  } finally { await accepted.release(); }
  await settleRender(teacher);
  assert.equal(await text(teacher, '已受理反馈').count(), 0);
  assert.equal(await note.inputValue(), '撤权后清除的审核意见');
  const detailRefresh = await holdResponse(teacher, '**/api/v1/admin/appeals?appeal_id=' + feedbackPath);
  await focusPage(teacher);
  await detailRefresh.received;
  assert.ok(await button(teacher, '确认结案').isDisabled());
  assert.equal(await teacher.getByLabel('处理意见').inputValue(), '撤权后清除的审核意见');
  await detailRefresh.release();
  await shown(teacher.getByRole('button', { name: '确认结案', disabled: false }));

  const account = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
  const role = { account_id: account.id, role: 'reviewer' };
  await db.roleGrant.delete({ where: { account_id_role: role } });
  try {
    const identity = await holdResponse(teacher, '**/api/v1/me');
    const denied = teacher.waitForResponse(r => r.url().includes('/resolution-candidates') && r.status() === 403);
    await teacher.getByLabel('处理方式').selectOption('rekey_hours');
    await denied;
    await identity.received;
    await settleRender(teacher);
    assert.equal(await teacher.getByLabel('处理意见').count(), 0);
    assert.equal(await teacher.getByText('学生说明', { exact: true }).count(), 0);
    assert.equal(await teacher.locator('.hour-appeals .entry-list a').count(), 0);
    await identity.release();
    await shown(text(teacher, '当前账号无后台权限'));
  } finally { await db.roleGrant.create({ data: role }); }

  async function close(path, method, missing) {
    await teacher.goto(admin + '/manage/appeals/' + path.split('/').at(-1));
    await teacher.getByLabel('处理方式').selectOption(method);
    if (missing) await teacher.getByLabel('结果来源').selectOption('group');
    await teacher.getByLabel('已批准的结果').selectOption(groupId);
    await teacher.getByLabel('处理意见').fill('后台核对后确认结案，含内部姓名 ' + b.account.display_name);
    await button(teacher, '确认结案').click();
    await shown(text(teacher, '反馈已结案，学生可查看本人的处理结果'));
    const queue = teacher.locator('main .record-list-pane'), panel = teacher.locator('main .record-detail-pane');
    for (const width of [390, 700, 701, 1023, 1024, 1920, 1440]) {
      await teacher.setViewportSize({ width, height: 900 });
      assert.equal(await queue.isVisible(), width >= 1024);
      await shown(panel);
      await fits(teacher);
    }
    if (missing) await capture(teacher, 'appeal-workspace');
  }
  await close(wrongPath, 'rekey_hours', false);
  await close(missingPath, 'add_missing_hours', true);
  await worker.drain();
  await link(student, '通知').click();
  await text(student, '本人反馈已有处理结果').click();
  await link(student, '查看这条反馈').click();
  await student.waitForURL(url => url.pathname === wrongPath);
  await shown(text(student, '本人错记时长已撤销'));
  assert.equal(await text(student, b.account.display_name).count(), 0);
  await secondStudent.goto(web + missingPath);
  await shown(text(secondStudent, '本人 2.0 小时已补记'));
  assert.equal(await text(secondStudent, a.account.display_name).count(), 0);

  await tab(owner, '时长批次');
  const reviewDays = [10, 11, 12, 13, 14, 15].map(ledgerDay);
  await sendWorkbook(owner, '跨页核实.xlsx', ledgerWorkbook(activity, reviewDays.map((serviceDay, i) => ({
    student: a, day: serviceDay, flag: i === 0 || i === 5 ? '有' : '无',
    note: i === 0 || i === 5 ? '现场记录需要核实' : '已核对实际服务',
  }))));
  await teacher.goto(admin + '/hours');
  await link(teacher, /跨页核实\.xlsx/).click();
  await button(teacher, '批准整批').click();
  await shown(text(teacher, '请为全部待核实行填写结论与意见'));
  await pickOption(teacher, '每页', '5 条');
  async function openRowReview(number) {
    const trigger = button(teacher, '核实原表第' + number + '行');
    await trigger.click();
    const heading = teacher.getByRole('heading', { name: '原表第 ' + number + ' 行核实', exact: true });
    await heading.waitFor();
    assert.ok(await heading.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return document.activeElement === el && rect.bottom > 0 && rect.top < innerHeight;
    }));
    const adjacent = await heading.evaluate(el => el.closest('tr')?.previousElementSibling
      ?.querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label'));
    assert.equal(adjacent, await trigger.getAttribute('aria-label'));
  }
  await openRowReview(2);
  await teacher.getByLabel('属实', { exact: true }).check();
  await teacher.getByLabel('第2行意见').fill('核实属实，相关情况已登记。');
  await button(teacher, '下一页').click();
  await teacher.setViewportSize({ width: 390, height: 900 });
  await openRowReview(7);
  await teacher.getByLabel('不成立', { exact: true }).check();
  await teacher.getByLabel('第7行意见').fill('复核为误报。');
  await button(teacher.getByRole('group', { name: '原表行范围' }), '待核实行').click();
  await openRowReview(2);
  await fits(teacher);
  await teacher.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await teacher.getByLabel('第2行意见').inputValue(), '核实属实，相关情况已登记。');
  await shown(text(teacher, '全批 6 行 · 预计差额 +12.0 小时'));
  const extra = await ledgerActivity(db, manager.account_id, '时长警告复核活动');
  await seedApprovedHours(db, { student_id: a.id, activity_id: extra.id, service_date: new Date(reviewDays[0]),
    hours: '23.0', version: 1, status: 'current', origin_schedule_revision: 1, misconduct_reported: 'none', misconduct_version: 0 }, manager.account_id);
  const firstRequest = teacher.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/admin/hour-imports/'));
  await button(teacher, '批准整批').click();
  const firstKey = (await firstRequest).headers()['idempotency-key'];
  await shown(text(teacher, '警告已变化，请复核最新结果'));
  await shown(text(teacher, /当日预计 25.0 小时/));
  assert.equal(await teacher.getByLabel('第2行意见').inputValue(), '核实属实，相关情况已登记。');
  await teacher.getByLabel('警告接受依据').fill('跨活动的原始签到记录已逐一复核');
  const secondRequest = teacher.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/admin/hour-imports/'));
  await button(teacher, '批准整批').click();
  assert.notEqual((await secondRequest).headers()['idempotency-key'], firstKey);
  await shown(text(teacher, '批次已批准，正式时长已更新'));
  await shown(text(teacher, /属实 · 核实属实/));
  await shown(text(teacher, /不成立 · 复核为误报/));

  // 同一真实修复组的两笔目标均超出当日 24 小时，核对工作表行号到配对序号的展示。
  const days = reviewDays.slice(0, 2);
  const records = await db.hourRecord.findMany({ where: { activity_id: activity.id, student_id: a.id,
    service_date: { in: days.map(day => new Date(day)) }, status: 'current' }, orderBy: { service_date: 'asc' } });
  assert.equal(records.length, 2);
  const csrf = await (await owner.request.get(web + '/api/v1/auth/csrf')).json();
  const response = await owner.request.post(web + '/api/v1/organizer/hour-correction-groups', {
    headers: { 'X-CSRF-Token': csrf.data.csrf_token, 'Idempotency-Key': randomUUID() },
    data: { reason: '核对配对编号', items: records.map(record => ({
      source_record_id: record.id, expected_source_version: record.version,
      target_student_no: b.student_no, target_student_name: b.account.display_name, target_activity_id: activity.id,
      target_service_date: record.service_date.toISOString().slice(0, 10), target_schedule_revision: 1,
      credited_hours: '25.0', reason: '核实当日服务情况',
    })) },
  });
  const group = await response.json();
  assert.equal(response.status(), 201, JSON.stringify(group));
  await teacher.goto(admin + '/manage/corrections/' + group.data.id);
  const warningList = teacher.getByRole('region', { name: '时长警告' });
  await shown(warningList.getByText('第 1 对 ·', { exact: true }));
  await shown(warningList.getByText('第 2 对 ·', { exact: true }));
  assert.equal(await warningList.locator('li').count(), 2);

  const target = await db.hourRecord.findFirstOrThrow({ where: { student_id: b.id, activity_id: activity.id, status: 'current' } });
  await owner.goto(web + '/managed/' + activity.id + '/hours?record=' + target.id);
  await owner.getByText('处理', { exact: true }).click();
  const incident = await db.incident.findFirstOrThrow({ where: { student_id: a.id, activity_id: activity.id, status: 'confirmed' } });
  await teacher.goto(admin + '/manage/incidents?incident_id=' + incident.id);
  for (const [page, start, title, submit, suffix] of [
    [owner, '申请撤销', '申请撤销整笔时长', '提交撤销申请', '/hour-records/' + target.id + '/void-requests'],
    [teacher, '处理撤销', '撤销已确认异常', '确认撤销异常', '/incidents/' + incident.id + '/revoke'],
  ]) {
    let writes = 0;
    const matches = request => request.method() === 'POST' && request.url().endsWith(suffix);
    const count = request => { if (matches(request)) writes++; };
    page.on('request', count);
    try {
      const dialog = page.getByRole('dialog', { name: title });
      await button(page, start).click();
      await dialog.getByLabel('撤销原因').fill('暂缓办理');
      await button(dialog, '取消').click();
      const discard = page.getByRole('dialog', { name: '放弃未保存的内容？' });
      await button(discard, '继续编辑').click();
      assert.equal(await dialog.getByLabel('撤销原因').inputValue(), '暂缓办理');
      await page.keyboard.press('Escape');
      await button(discard, '确认放弃').click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(writes, 0);
      await button(page, start).click();
      assert.equal(await button(dialog, submit).isDisabled(), true);
      await dialog.getByLabel('撤销原因').fill('复核原始记录后撤销');
      const [response] = await Promise.all([
        page.waitForResponse(r => matches(r.request())),
        button(dialog, submit).click(),
      ]);
      assert.ok(response.ok(), String(response.status()));
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(writes, 1);
    } finally { page.off('request', count); }
  }
  assert.equal(await db.hourImportBatch.count({ where: { void_record_id: target.id, status: 'pending_review' } }), 1);
  assert.equal((await db.incident.findUniqueOrThrow({ where: { id: incident.id } })).status, 'revoked');
}
