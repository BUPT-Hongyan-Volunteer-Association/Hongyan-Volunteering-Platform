import assert from 'node:assert/strict';
import { button, fits, link, settleRender } from './page-environment.mjs';
import { buildWorkbook, rosterSheet } from './xlsx-fixture.mjs';

const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const workbook = (rows) =>
  buildWorkbook({ sheets: [rosterSheet(rows)], prefix: true, sharedStrings: true });

async function chooseRoster(page, file) {
  const picker = page.getByRole('button', { name: /选择或拖入学生建档模板|开始新批次|重新选择文件/ });
  await picker.waitFor();
  const chooser = page.waitForEvent('filechooser');
  await picker.click();
  await (await chooser).setFiles(file);
}

/** 老师从后台真实上传名单、按原表行定位错误、修正后确认，并在学生档案中查到新学生。 */
export async function checkStudentImportPages(page, admin, { fits, pickOption, db, holdResponse }) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const chip = (text) =>
    page.locator('.page-heading .state-chip').filter({ hasText: text }).first();
  const upload = file => chooseRoster(page, file);
  const profile = ['0000001201', '页面导入学生', '2026', '0000001301'];
  const invalid = workbook([
    { number: 2, values: profile },
    { number: 3, values: profile, extra: { G: '多余列' } },
    ...Array.from({ length: 99 }, (_, index) => ({
      number: index + 4,
      values: [String(2026940000 + index), '分页学生' + index, index === 0 || index === 98 ? '大一' : '2026', ''],
    })),
  ]);
  const fixed = workbook([{ number: 2, values: profile }]);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(admin);
  await page.getByRole('navigation', { name: '后台导航' }).getByRole('link', { name: '学生档案', exact: true }).click();
  await page.getByRole('link', { name: '导入学生名单建档' }).click();
  await page.waitForURL('**/manage/imports');
  await page.getByRole('heading', { name: '建档导入' }).waitFor();
  await page.getByRole('button', { name: '选择或拖入学生建档模板' }).waitFor();

  await upload({ name: '名单.txt', buffer: Buffer.from('名单'), mimeType: 'text/plain' });
  await button('重新选择名单').waitFor();
  assert.equal(await button('重试读取').count(), 0);
  // 相同资料的第二行在 G 列多填一项：预览必须保留该行错误并阻止确认
  let statusReads = 0, rowReads = 0, publish = false;
  const pollRoute = url => /\/admin\/student-imports\/[a-f0-9-]+$/.test(url.pathname);
  const countRows = req => { if (/\/student-imports\/[a-f0-9-]+\/rows\?/.test(req.url())) rowReads++; };
  const holdValidation = async route => {
    const response = await route.fetch();
    if (!response.ok() || publish) return route.fulfill({ response });
    const json = await response.json();
    json.data.status = 'validating'; statusReads++;
    await route.fulfill({ response, json });
  };
  page.on('request', countRows);
  await page.route(pollRoute, holdValidation);
  const uploadPath = url => url.pathname === '/api/v1/admin/student-imports';
  let firstKey;
  await page.route(uploadPath, async route => {
    firstKey = route.request().headers()['idempotency-key'];
    const accepted = await route.fetch();
    assert.equal(accepted.status(), 202);
    await route.abort('failed');
  }, { times: 1 });
  await upload({
    name: '含错误名单.xlsx',
    buffer: invalid,
    mimeType,
  });
  const replay = page.waitForRequest(req => uploadPath(new URL(req.url())) && req.method() === 'POST');
  await button('重试上传').click();
  assert.ok(firstKey);
  assert.equal((await replay).headers()['idempotency-key'], firstKey);
  try {
    await page.waitForFunction(() => document.querySelector('.page-heading .state-chip')?.textContent?.includes('校验'));
    while (statusReads < 3) await page.waitForResponse(response => pollRoute(new URL(response.url())), { timeout: 5000 });
    assert.equal(rowReads, 1);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const before = statusReads;
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(statusReads, before);
    publish = true;
    await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    await chip('内容有误').waitFor();
    await page.locator('tr[data-row="3"]').waitFor();
    assert.equal(rowReads, 2);
  } finally {
    await page.unroute(pollRoute, holdValidation);
    page.off('request', countRows);
  }
  await chip('内容有误').waitFor();
  const errorRow = page.locator('tr[data-row="3"]');
  await errorRow.waitFor();
  assert.match(await errorRow.innerText(), /错误/);
  for (const width of [390, 700, 701, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await errorRow.getByText(/错误/).first().waitFor();
    await fits(page);
  }
  assert.match(await errorRow.innerText(), /G/);
  assert.match(await errorRow.innerText(), /多余列|未知列|表格之外/);
  const badGradeRow = page.locator('tr[data-row="4"]');
  assert.equal(await badGradeRow.getByRole('cell', { name: '大一', exact: true }).count(), 1);
  assert.equal(await button('确认建档').count(), 0);
  await fits(page);

  await button('仅看错误行').click();
  const lastError = page.locator('tr[data-row="102"]');
  await lastError.waitFor();
  assert.equal(await page.locator('tr[data-row]').count(), 3);
  await link(page, '在全部行中定位原表第 102 行').click();
  await page.waitForFunction(() => document.activeElement?.id === 'import-row-102');
  assert.match(await page.getByRole('navigation', { name: '分页' }).innerText(), /2 \/ 2/);
  await button('上一页').click();
  await errorRow.waitFor();

  // 第二页暂不可用时保留第一页，重试时仍请求第二页。
  await page.route(
    url => url.pathname.endsWith('/rows') && url.searchParams.get('page') === '2',
    route => route.fulfill({ status: 503, json: { message: '明细服务暂不可用' } }),
    { times: 1 },
  );
  await button('下一页').click();
  const retryPage = button('重试第 2 页');
  await retryPage.waitFor();
  assert.ok(await errorRow.isVisible());
  await retryPage.click();
  await page.locator('tr[data-row="102"]').waitFor();
  assert.equal(await retryPage.count(), 0);

  // 从第 2 页重传时，第 1 页的迟到响应不能替换新批次的明细或改变返回页。
  const previousPath = new URL(page.url()).pathname;
  const slowRows = await holdResponse(page, url =>
    url.pathname.endsWith('/' + previousPath.split('/').at(-1) + '/rows') && url.searchParams.get('page') === '1');
  await button('上一页').click();
  try {
    await slowRows.received;
    await upload({ name: '修正名单.xlsx', buffer: fixed, mimeType });
    await chip('待确认').waitFor();
    await page.locator('tr[data-row="2"]').waitFor();
  } finally {
    await slowRows.release();
  }
  await settleRender(page);
  assert.equal(await page.locator('tr[data-row]').count(), 1);
  assert.equal(await link(page, '查看重传前批次').getAttribute('href'), previousPath + '?page=2');
  await button('确认建档').click();
  await chip('已建档').waitFor();
  await page.getByText('已确认建档，可在学生档案中查到新学生').waitFor();
  await fits(page);

  // 切换批次：旧批次详情响应较慢时不得覆盖新批次，确认必须作用于当前批次
  const uploadReady = async (name, studentNo) => {
    const before = new URL(page.url()).pathname;
    await upload({
      name,
      buffer: workbook([{ number: 2, values: [studentNo, '切换学生' + studentNo.slice(-2), '2026', ''] }]),
      mimeType,
    });
    await page.waitForURL(
      (url) => url.pathname !== before && /^\/manage\/imports\/[0-9a-f-]{36}$/.test(url.pathname),
    );
    await chip('待确认').waitFor();
    return new URL(page.url()).pathname.split('/').pop();
  };
  const firstId = await uploadReady('切换甲.xlsx', '0000001202');
  const secondId = await uploadReady('切换乙.xlsx', '0000001203');
  const slowDetail = await holdResponse(page, '**/admin/student-imports/' + firstId);
  const navigateInApp = async (path) => {
    await page.evaluate((target) => {
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
  };
  await navigateInApp('/manage/imports/' + firstId);
  await slowDetail.received;
  await navigateInApp('/manage/imports/' + secondId);
  await page.waitForURL('**/manage/imports/' + secondId);
  await chip('待确认').waitFor();
  await slowDetail.release();
  const batchHeading = page.locator('.batch-summary h2');
  await batchHeading.waitFor();
  assert.match(await batchHeading.innerText(), new RegExp(secondId.slice(0, 8)));
  await button('确认建档').click();
  await chip('已建档').waitFor();
  assert.equal(await db.account.count({ where: { username: '0000001202' } }), 0);
  assert.equal(await db.account.count({ where: { username: '0000001203' } }), 1);

  // 确认冲突：校验后另一老师先建档，当前批次确认返回 409 并保留原表行号
  const conflictNo = '0000001204';
  const beforeConflict = new URL(page.url()).pathname;
  await upload({
    name: '资料冲突.xlsx',
    buffer: workbook([{ number: 2, values: [conflictNo, '页面冲突甲', '2026', ''] }]),
    mimeType,
  });
  await page.waitForURL((url) => url.pathname !== beforeConflict);
  await chip('待确认').waitFor();
  await db.account.create({
    data: {
      username: conflictNo,
      display_name: '另一老师版本',
      password_hash: 'fixture',
      student: { create: { student_no: conflictNo } },
    },
  });
  const conflictId = new URL(page.url()).pathname.split('/').at(-1);
  const refresh = await holdResponse(page, '**/admin/student-imports/' + conflictId);
  const conflict = page.locator('.conflict-panel');
  await button('确认建档').click();
  try {
    await refresh.received;
    assert.match(await conflict.innerText(), /原表第 2 行/);
    assert.match(await conflict.innerText(), /不一致/);
  } finally {
    await refresh.release();
  }
  await page.getByRole('button', { name: '确认建档', exact: true, disabled: false }).waitFor();
  assert.ok(await conflict.isVisible());
  assert.equal(await chip('待确认').count(), 1);

  // A failed confirmation arriving after navigation belongs only to its original batch.
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/admin/student-imports/*/commit', async route => {
    const response = await route.fetch();
    held.resolve(response.status());
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await button('确认建档').click();
  try {
    assert.equal(await held.promise, 409);
    await navigateInApp('/manage/imports/' + firstId);
    await chip('待确认').waitFor();
  } finally {
    release.resolve();
  }
  await page.waitForFunction(() => document.querySelector('.page-actions button')?.disabled === false);
  assert.equal(await conflict.count(), 0);
  assert.match(await batchHeading.innerText(), new RegExp(firstId.slice(0, 8)));

  // A version conflict has no row details and must remain visible after the reread.
  await db.studentImportBatch.update({ where: { id: firstId }, data: { version: { increment: 1 } } });
  const reread = page.waitForResponse(response =>
    response.url().endsWith('/admin/student-imports/' + firstId) && response.request().method() === 'GET');
  await button('确认建档').click();
  await reread;
  await page.waitForFunction(() => document.querySelector('.page-actions button')?.disabled === false);
  assert.match(await conflict.innerText(), /版本|刷新/);
  assert.equal(await conflict.locator('li').count(), 0);

  // 学生档案列表读取真实数据
  await page.getByRole('navigation', { name: '后台导航' }).getByRole('link', { name: '学生档案', exact: true }).click();
  await page.waitForURL('**/manage/students');
  await page.getByRole('heading', { name: '学生档案' }).waitFor();
  await page.getByLabel('学号或姓名').fill('0000001201');
  await button('查询').click();
  const studentRow = page.getByRole('row', { name: /0000001201/ });
  await studentRow.waitFor();
  assert.match(await studentRow.innerText(), /页面导入学生/);
  assert.match(await studentRow.innerText(), /2026级/);
  assert.match(await studentRow.innerText(), /启用/);
  await pickOption(page, '年级', '2026级');
  await page.waitForURL(url => url.searchParams.get('grade') === '2026');
  assert.equal(new URL(page.url()).searchParams.get('q'), '0000001201');
  await studentRow.waitFor();
  await pickOption(page, '年级', '全部年级');
  await page.waitForURL(url => !url.searchParams.has('grade'));
  await studentRow.waitFor();
  const repeatedSearch = page.waitForResponse('**/api/v1/admin/students?*q=0000001201*');
  await button('查询').click();
  assert.equal((await repeatedSearch).status(), 200, '相同条件再次查询也应读取最新档案');
  await studentRow.waitFor();
  await fits(page);

  // 教师后台批量导出与跨页勾选
  await button('批量导出').click();
  await button('下载学生档案').waitFor({ timeout: 30000 });
  const filterDownload = page.waitForEvent('download');
  await button('下载学生档案').click();
  assert.match((await filterDownload).suggestedFilename(), /学生档案/);
  await page.getByLabel('学号或姓名').fill('0000001202');
  assert.ok(await button('批量导出').isDisabled());
  assert.ok(await button('下载学生档案').isDisabled());
  await page.route(url => url.pathname === '/api/v1/admin/students' && url.searchParams.get('q') === '0000001202',
    route => route.abort(), { times: 1 });
  await button('查询').click();
  await button('重试读取').waitFor();
  assert.ok(await button('批量导出').isDisabled(), '读取失败时暂停批量导出');
  assert.equal(await button('下载学生档案').count(), 0);
  await button('重试读取').click();
  await page.getByText('没有匹配的学生档案').waitFor();

  for (let index = 0; index < 21; index++) {
    const username = '0000006' + String(index).padStart(3, '0');
    await db.account.create({
      data: {
        username, display_name: '勾选学生' + String(index).padStart(2, '0'),
        password_hash: 'fixture', must_change_password: false,
        roles: { create: { role: 'student' } },
        student: { create: { student_no: username } },
      },
    });
  }
  await page.goto(admin + '/manage/students');
  await page.getByRole('table').waitFor();
  await page.getByLabel(/^选择学生 /).first().check();
  await page.getByLabel('学号或姓名').fill('未提交的搜索词');
  await button('下一页').click();
  await page.getByRole('navigation', { name: '分页' }).getByText(/^第\s*2\s*\//).waitFor();
  const secondChoice = page.getByLabel(/^选择学生 /).first();
  const secondChoiceLabel = await secondChoice.getAttribute('aria-label');
  await secondChoice.check();
  await button(/^导出所选学生（2）$/).waitFor();
  assert.equal(await page.getByLabel('学号或姓名').inputValue(), '未提交的搜索词');
  assert.ok(await button('批量导出').isDisabled());
  const selectedDownload = page.waitForEvent('download');
  await button(/^导出所选学生（2）$/).click();
  await button('下载所选学生').waitFor({ timeout: 30000 });
  await button('下载所选学生').click();
  assert.match((await selectedDownload).suggestedFilename(), /学生档案/);
  await page.getByLabel(secondChoiceLabel, { exact: true }).uncheck();
  await button(/^导出所选学生（1）$/).waitFor();
  assert.equal(await button('下载所选学生').count(), 0);
  await page.goto(admin + '/manage/students?q=0000001201');
  await studentRow.waitFor();

  // 手机视口不产生横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('heading', { name: '学生档案' }).waitFor();
  await studentRow.waitFor();
  await fits(page);
  assert.deepEqual(await studentRow.locator('.actions a').allTextContents(), ['核对账号', '修正资料', '查看时长']);
  assert.ok(await studentRow.evaluate(row => {
    const table = row.closest('.scroll-table');
    return table.scrollWidth <= table.clientWidth + 1 &&
      [...row.querySelectorAll('.actions a')].every(link => link.getBoundingClientRect().height >= 44);
  }), '手机上可直接核对该学生和办理入口');
  await page.goto(admin + '/manage/imports');
  await page.getByRole('heading', { name: '建档导入' }).waitFor();
  await fits(page);
  // 恢复老师页面的桌面视口，避免影响后续共用该页面的回归。
  await page.setViewportSize({ width: 1440, height: 900 });
}
export async function checkProfileCorrectionPages(page, admin) {
  const number = '0000001501';
  const original = [number, '建档核对甲', '2026', '0000000301'];
  const corrected = [number, '杨同学', '2025', '0000000401'];
  const newcomer = ['0000001502', '建档核对乙', '2026', ''];
  const nav = page.getByRole('navigation', { name: '后台导航' });
  const upload = async (name, entries, status) => {
    const previous = new URL(page.url()).pathname;
    await chooseRoster(page, {
      name: name + '.xlsx', mimeType,
      buffer: workbook(entries.map((values, index) => ({ number: index + 2, values }))),
    });
    await page.waitForURL(url => url.pathname !== previous);
    await page.locator('.page-heading .state-chip').filter({ hasText: status }).waitFor();
    return new URL(page.url()).pathname;
  };
  const commit = async (created, skipped) => {
    await button(page, '确认建档').click();
    await page.locator('.page-heading .state-chip').filter({ hasText: '已建档' }).waitFor();
    assert.match(await page.locator('.batch-summary').innerText(),
      new RegExp('新建 ' + created + ' 行 · 跳过 ' + skipped + ' 行 · 错误 0 行'));
  };
  await page.goto(admin);
  await link(nav, '学生档案').click();
  await link(page, '导入学生名单建档').click();
  const first = await upload('原始建档', [original], '待确认');
  await commit(1, 0);
  const conflict = await upload('待核对的班级名单', [corrected, newcomer], '内容有误');
  const firstRow = page.locator('tr[data-row="2"]');
  await button(page, '仅看错误行').click();
  await firstRow.getByRole('link', { name: /修正资料/ }).click();
  const field = (win, name) => win.getByLabel(name, { exact: true });
  assert.equal(await field(page, '学号').inputValue(), number);
  assert.ok(await field(page, '学号').getAttribute('readonly') !== null);
  assert.equal(await field(page, '姓名').inputValue(), original[1]);
  await page.getByText('名单值 · ' + corrected[1], { exact: true }).waitFor();
  await page.getByText('名单值 · ' + corrected[3], { exact: true }).waitFor();
  await field(page, '姓名').fill(corrected[1]);
  await field(page, '班级').fill(corrected[3]);
  const reason = '复核建档姓名及班级';
  await field(page, '修正原因').fill(reason);

  const other = await page.context().newPage();
  try {
    await other.goto(admin);
    await link(other.getByRole('navigation', { name: '后台导航' }), '学生档案').click();
    await field(other, '学号或姓名').fill(number);
    await button(other, '查询').click();
    const editProfile = other.getByRole('row', { name: new RegExp(number) }).getByRole('link', { name: /修正资料/ });
    await editProfile.waitFor();
    const profileReads = [];
    const trackRead = request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && /^\/api\/v1\/admin\/(?:students|accounts)(?:\/|$)/.test(path)) profileReads.push(path);
    };
    other.on('request', trackRead);
    await editProfile.click();
    await other.getByRole('heading', { name: '修正学生资料' }).waitFor();
    await field(other, '年级').fill(corrected[2]);
    other.off('request', trackRead);
    assert.deepEqual(profileReads, ['/api/v1/admin/students/by-number/' + number]);
    await field(other, '修正原因').fill('复核入学年份');
    await button(other, '确认保存').click();
    await other.getByText(/学生资料已保存/).first().waitFor();
  } finally {
    await other.close();
  }

  const patch = () => page.waitForResponse(r => r.request().method() === 'PATCH' &&
    new URL(r.url()).pathname.startsWith('/api/v1/admin/students/'));
  const stale = patch();
  await button(page, '确认保存').click();
  assert.equal((await stale).status(), 409);
  const review = button(page, '复核后保存');
  await review.waitFor();
  assert.equal(await field(page, '姓名').inputValue(), corrected[1]);
  assert.equal(await field(page, '班级').inputValue(), corrected[3]);
  assert.equal(await field(page, '年级').inputValue(), corrected[2]);
  assert.equal(await field(page, '修正原因').inputValue(), reason);
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const saving = patch();
  await review.click();
  const saved = await saving;
  assert.equal(saved.status(), 200);
  const student = (await saved.json()).data;
  assert.deepEqual(saved.request().postDataJSON(), {
    expected_version: student.version - 1, name: corrected[1], class_name: corrected[3], reason,
  });
  await page.getByText(/学生资料已保存/).first().waitFor();
  await link(page, '返回建档预览').click();
  await page.waitForURL(url => url.pathname === conflict && url.searchParams.get('row') === '2');
  assert.equal(new URL(page.url()).searchParams.get('errors'), '1');
  assert.match(await firstRow.innerText(), /错误/);
  await upload('已核对的班级名单', [corrected, newcomer], '待确认');
  await commit(1, 1);

  // 文件内矛盾的两行都留在源表解决。只改文件再确认不能产生资料修正审计。
  await upload('源表资料有误', [original, newcomer, [newcomer[0], '误填姓名', '2026', '']], '内容有误');
  await firstRow.getByRole('link', { name: /修正资料/ }).waitFor();
  for (const index of [3, 4]) {
    const row = page.locator('tr[data-row="' + index + '"]');
    assert.match(await row.innerText(), /不一致|矛盾|文件内/);
    assert.equal(await row.getByRole('link').count(), 0);
  }
  await upload('仅修正工作簿', [corrected, newcomer], '待确认');
  await commit(0, 2);
  await page.goto(admin + first);
  assert.match(await firstRow.innerText(), new RegExp(original[1]));

  await link(nav, '审计记录').click();
  await field(page, '对象 ID').fill(student.id);
  await button(page, '查询').click();
  await page.getByText('共 2 条', { exact: true }).waitFor();
  const audit = page.getByRole('row').filter({ hasText: reason });
  await audit.getByText('查看变更').click();
  assert.match(await audit.innerText(), /更新学生档案/);
  assert.match(await audit.innerText(), /杨＊/);
  assert.match(await audit.innerText(), /\*{6}0401/);
  assert.doesNotMatch(await audit.innerText(), /杨同学|0000000401/);
}
