import test from 'node:test';
import assert from 'node:assert/strict';
import { strFromU8, unzipSync } from 'fflate';
import { scan, attr } from '../dist/ooxml.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp } from '../dist/app.js';
import { Database } from '../dist/database.js';
import { StudentImportService } from '../dist/students/import.service.js';
import { WorkbookCpu } from '../dist/jobs/workbook-cpu.js';
import { validate } from '../dist/validation.js';
import { browser, result, waitForBatch, withFlowAccounts, xlsxType } from './api-client.mjs';
import { prepareTestDatabase, revokeWhileBlocked, seedStudents } from './prepare-test-database.mjs';
import { buildWorkbook, rosterSheet } from './xlsx-fixture.mjs';

const template = readFileSync(
  new URL('../../../packages/contracts/templates/学生建档导入模板_v1.5.xlsx', import.meta.url),
);

test('下载模板的输入校验与五列表头对齐', () => {
  const xml = strFromU8(unzipSync(template)['xl/worksheets/sheet1.xml']);
  const validationTitles = {};
  scan(xml, { open(tag) {
    if (tag.local === 'dataValidation') validationTitles[attr(tag, 'sqref')] = attr(tag, 'errorTitle');
  } });
  assert.deepEqual(validationTitles, {
    'A2:A5001': '十位数字学号', 'B2:B5001': '姓名', 'C2:C5001': '年级',
    'D2:D5001': '十位数字班级', 'E2:E5001': '学院',
  });
});

const imports = '/admin/student-imports';
const batchPath = batch => imports + '/' + batch.id;
const uploadRoster = (client, bytes, filename = '学生建档导入模板.xlsx', options) =>
  client.upload(imports, bytes, filename, { type: xlsxType, ...options });

const workbook = (rows, options = {}) =>
  buildWorkbook({ sheets: [rosterSheet(rows, options)], prefix: true, sharedStrings: true });
const num = (value) => ({ n: String(value) });
const formula = (value, result) => ({ f: value, v: result });

async function pendingImport(db, studentNo, name, source_name, validation_lease_until) {
  const bytes = workbook([{ number: 2, values: [studentNo, name, '', ''] }]);
  const creator = await db.account.findUniqueOrThrow({ where: { username: 'demo.teacher' } });
  return db.studentImportBatch.create({ data: {
    created_by: creator.id, source_name, source_data: bytes, validation_lease_until,
    source_hash: createHash('sha256').update(bytes).digest('hex'),
  } });
}

const commitBody = (batch) => ({
  expected_version: batch.version,
  source_hash: batch.source_hash,
});

test('学生名单导入校验、预览、确认与首次登录在真实 PostgreSQL 上保持一致', async (t) => {
  await withFlowAccounts(t, async ({ db, app, base, teacher, student, studentPassword, newSession, sample }) => {
    const upload = (bytes, filename, key) => uploadRoster(teacher, bytes, filename, { key });
    const waitImport = batch => waitForBatch(teacher, batchPath(batch));
    async function previewFile(bytes, filename = '名单.xlsx') {
      const accepted = result(await upload(bytes, filename), 202);
      return waitImport(accepted);
    }
    const previewRows = (rows, options) => previewFile(workbook(rows, options));
    const readRows = (batch, query = '') => teacher.read(batchPath(batch) + '/rows' + query);
    const confirm = (batch, key) => teacher.write('POST', batchPath(batch) + '/commit', commitBody(batch), key);
    const retryImport = (batch, key) => teacher.write('POST', batchPath(batch) + '/retry',
      { expected_version: batch.version }, key);

    await t.test('上传限 5 MB，只接受 v1.5 模板的工作表与必需表头', async () => {
      for (const size of [5_242_881, 6_500_000]) {
        const oversized = Buffer.alloc(size);
        oversized.write('PK');
        const response = await upload(oversized, size === 6_500_000 ? '名单.xlsx' : undefined);
        assert.equal(response.status, 422);
        assert.equal(response.code, 'validation_error');
        if (size === 5_242_881) assert.equal(response.details[0].field, 'file');
      }
      assert.equal((await upload(workbook([]), '名单.csv')).status, 422);
      assert.equal((await upload(Buffer.from('not a workbook'), '名单.xlsx')).status, 422);
      assert.equal((await teacher.write('POST', imports)).status, 422);

      const blank = await previewFile(template, '学生建档导入模板_v1.5.xlsx');
      assert.equal(blank.status, 'invalid');
      assert.match(blank.error_message, /未找到可导入的数据行/);

      const wrongSheet = await previewFile(buildWorkbook({
        sheets: [rosterSheet([{ number: 2, values: ['0000000901', '测试', '', ''] }], { name: '填写说明' })],
      }));
      assert.equal(wrongSheet.status, 'invalid');
      assert.match(wrongSheet.error_message, /学生建档/);

      const wrongHeader = await previewFile(buildWorkbook({
        sheets: [rosterSheet([{ number: 2, values: ['0000000902', '测试'] }],
          { columnOrder: ['学号', '姓名', '年级', '编号'] })],
      }));
      assert.equal(wrongHeader.status, 'invalid');
      assert.match(wrongHeader.error_message, /表头/);

      const tooMany = await previewRows(Array.from({ length: 5_001 }, (_, index) => ({
        number: index + 2, values: [String(8100000000 + index), '超限学生' + index, '', ''],
      })));
      assert.equal(tooMany.status, 'invalid');
      assert.match(tooMany.error_message, /5,000/);
    });

    await t.test('上传幂等键只受理一次，内容变化时冲突', async () => {
      const bytes = workbook([{ number: 2, values: ['0000000903', '幂等甲', '', ''] }]);
      const key = randomUUID();
      const first = await upload(bytes, '幂等.xlsx', key);
      assert.equal(first.status, 202);
      const repeated = await upload(bytes, '幂等.xlsx', key);
      assert.deepEqual(repeated, first);
      assert.equal((await waitImport(first.data)).status, 'ready');
      const changed = await upload(
        workbook([{ number: 2, values: ['0000000904', '幂等乙', '', ''] }]),
        '幂等.xlsx',
        key,
      );
      assert.equal(changed.status, 409);
      assert.equal(changed.code, 'conflict');
    });

    await t.test('预览按原表行号定位格式、公式、数值、未知列与资料冲突', async () => {
      const rows = [
        { number: 2, values: ['0000000101', '张三', '2026', '0000000201'] },
        { number: 3, values: ['0000000001', '体验学生', '', ''] },
        { number: 4, values: ['0000000002', '甲负责人改名', '', ''] },
        { number: 5, values: ['0000000101', '张三', '2026', '0000000201'] },
        { number: 6, values: ['0000000102', '李四', '', '123'] },
        { number: 7, values: [num(1234567890), '数值学号', '', ''] },
        { number: 8, values: [formula('A2', '0000000101'), '公式学号', '', ''] },
        {
          number: 9,
          values: [],
          extra: { A: { blank: true }, B: { blank: true }, C: { blank: true }, D: { blank: true }, E: { blank: true } },
        },
        { number: 10, values: ['0000000103', { inline: '王五' }, '', ''] },
        { number: 11, values: ['0000000104', '未知列', '', ''], extra: { G: '多余' } },
        { number: 250, values: ['0000000105', '赵六', '', ''] },
      ];
      const batch = await previewRows(rows, { dimension: 'A1:E201', tableRef: 'A1:E201' });
      assert.equal(batch.status, 'invalid');
      assert.equal(batch.row_count, 10);
      assert.equal(batch.created_count, 3);
      assert.equal(batch.skipped_count, 2);
      assert.equal(batch.error_count, 5);
      assert.equal(batch.source_hash.length, 64);

      const preview = await readRows(batch, '?page_size=100');
      assert.equal(preview.total, 10);
      assert.deepEqual(
        preview.items.map((row) => row.row_number),
        [2, 3, 4, 5, 6, 7, 8, 10, 11, 250],
      );
      const byNumber = new Map(preview.items.map((row) => [row.row_number, row]));
      assert.equal(byNumber.get(2).action, 'create');
      assert.equal(byNumber.get(2).student_no, '0000000101');
      assert.equal(byNumber.get(2).class_name, '0000000201');
      assert.equal(byNumber.get(3).action, 'skip_identical');
      assert.equal(byNumber.get(3).student_no, '0000000001');
      assert.equal(byNumber.get(4).action, 'error');
      assert(byNumber.get(4).errors.some((error) => error.code === 'profile_conflict'));
      assert.equal(byNumber.get(5).action, 'skip_identical');
      assert(byNumber.get(6).errors.some((error) => error.field === 'class_name'));
      assert.equal(byNumber.get(7).raw_values.student_no, '1234567890');
      assert(!Object.hasOwn(byNumber.get(7), 'student_no'));
      assert(byNumber.get(7).errors.some((error) => error.code === 'not_text'));
      assert.equal(byNumber.get(8).raw_values.student_no, '=A2');
      assert(byNumber.get(8).errors.some((error) => error.code === 'formula_not_allowed'));
      assert.equal(byNumber.get(10).action, 'create');
      assert(byNumber.get(11).errors.some((error) => error.code === 'unknown_column' && error.field === 'G'));
      assert.equal(byNumber.get(250).action, 'create');
      assert(!byNumber.has(9));

      const paged = await readRows(batch, '?page_size=4&page=2');
      assert.equal(paged.total, 10);
      assert.deepEqual(
        paged.items.map((row) => row.row_number),
        [6, 7, 8, 10],
      );
      assert.equal((await teacher.request(batchPath(batch) + '/rows?page=0')).status, 422);

      const denied = await confirm(batch);
      assert.equal(denied.status, 409);
      assert.equal(denied.code, 'invalid_state');
      assert.equal((await student.request(batchPath(batch))).status, 403);
      assert.equal((await student.request(batchPath(batch) + '/rows')).status, 403);
      assert.equal((await uploadRoster(student, template)).status, 403);
      assert.equal((await student.write('POST', batchPath(batch) + '/commit', commitBody(batch))).status, 403);
    });

    await t.test('相同资料的第二行有行级错误时不被去重掩盖', async () => {
      const profile = ['0000000801', '重复行学生', '2026', '0000000901'];
      const batch = await previewRows([
        { number: 2, values: profile },
        { number: 3, values: profile, extra: { G: '多余列' } },
      ]);
      assert.equal(batch.status, 'invalid');
      assert.equal(batch.row_count, 2);
      assert.equal(batch.created_count, 1);
      assert.equal(batch.skipped_count, 0);
      assert.equal(batch.error_count, 1);
      const preview = await readRows(batch);
      const byNumber = new Map(preview.items.map((row) => [row.row_number, row]));
      assert.equal(byNumber.get(2).action, 'create');
      assert.equal(byNumber.get(3).action, 'error');
      assert(
        byNumber.get(3).errors.some((error) => error.code === 'unknown_column' && error.field === 'G'),
      );
      assert.equal(byNumber.get(3).raw_values.G, '多余列');
      const blocked = await confirm(batch);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.code, 'invalid_state');
    });

    const classmates = [
      { number: 2, values: ['0000000201', '陈一', '2026', '0000000301'] },
      { number: 3, values: ['0000000202', '陈二', '', ''] },
    ];
    await t.test('确认后新账号启用、以学号后六位首次登录并强制改密', async () => {
      const batch = await previewRows(classmates);
      assert.equal(batch.status, 'ready');
      assert.equal(batch.error_count, 0);
      assert.equal(batch.created_count, 2);
      const preview = await readRows(batch);
      assert.equal(preview.items.find(row => row.row_number === 2).grade, '2026');
      const key = randomUUID();
      const committed = await confirm(batch, key);
      assert.equal(committed.status, 200);
      assert.equal(committed.data.status, 'committed');
      assert.equal(committed.data.created_count, 2);
      assert.equal(committed.data.skipped_count, 0);
      assert.equal(committed.data.version, batch.version + 1);

      const stored = await db.account.findUniqueOrThrow({
        where: { username: '0000000201' },
        include: { roles: true, student: true },
      });
      assert.equal(stored.active, true);
      assert.equal(stored.must_change_password, true);
      assert.deepEqual(stored.roles.map((role) => role.role), ['student']);
      assert.equal(stored.student.student_no, '0000000201');
      assert.equal(stored.student.grade, '2026');
      assert.equal(stored.student.class_name, '0000000301');

      const newcomer = browser(base);
      const login = await newcomer.signIn('0000000201', '000201', 'fresh-password9');
      assert.equal(login.data.auth_state, 'password_change_required');
      assert.deepEqual(login.data.roles, ['student']);
      const me = await newcomer.request('/me');
      assert.equal(me.status, 200);
      assert.equal(me.data.student.student_no, '0000000201');
      assert.equal(me.data.display_name, '陈一');
      assert.equal((await newcomer.request('/admin/students')).status, 403);
      assert.equal((await newcomer.request(batchPath(batch))).status, 403);

      assert.deepEqual(await confirm(batch, key), committed);
      const again = await confirm(batch);
      assert.equal(again.status, 409);
      assert.equal(again.code, 'invalid_state');
    });

    await t.test('确认事务复核版本与源摘要，冲突整批回滚', async () => {
      const batch = await previewRows([{ number: 2, values: ['0000000203', '顾三', '', ''] }]);
      assert.equal(batch.status, 'ready');
      const stale = await confirm({ ...batch, version: batch.version + 1 });
      assert.equal(stale.status, 409);
      assert.equal(stale.code, 'version_conflict');
      const tampered = await confirm({ ...batch, source_hash: '0'.repeat(64) });
      assert.equal(tampered.status, 409);
      assert.equal(tampered.code, 'conflict');
      const key = randomUUID();
      const commit = () => confirm(batch, key);
      const blocked = await revokeWhileBlocked(db, (await teacher.read('/me')).account_id, 'reviewer',
        tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('student-import:0000000203', 0))`, commit);
      assert.equal(blocked.status, 403);
      assert.equal((await waitImport(batch)).status, 'ready');
      assert.equal(await db.student.count({ where: { student_no: '0000000203' } }), 0);
      const ok = await commit();
      assert.equal(ok.status, 200);
      assert.equal(ok.data.status, 'committed');
    });

    await t.test('重复导入不重置密码、不恢复停用账号、不新增角色', async () => {
      const before = await db.account.findUniqueOrThrow({
        where: { username: '0000000201' },
        include: { roles: true },
      });
      await db.account.update({ where: { id: before.id }, data: { active: false } });
      const batch = await previewRows(classmates);
      assert.equal(batch.status, 'ready');
      assert.equal(batch.created_count, 0);
      assert.equal(batch.skipped_count, 2);
      const preview = await readRows(batch);
      assert.equal(preview.items[0].action, 'skip_identical');
      assert.equal(preview.items[0].resulting_account_status, 'inactive');
      const committed = await confirm(batch);
      assert.equal(committed.status, 200);
      assert.equal(committed.data.created_count, 0);
      assert.equal(committed.data.skipped_count, 2);
      const after = await db.account.findUniqueOrThrow({
        where: { id: before.id },
        include: { roles: true },
      });
      assert.equal(after.password_hash, before.password_hash);
      assert.equal(after.active, false);
      assert.equal(after.must_change_password, false);
      assert.deepEqual(after.roles.map((role) => role.role), ['student']);
      const other = await db.account.findUniqueOrThrow({ where: { username: '0000000202' } });
      assert.equal(other.must_change_password, true);
      assert.equal(other.active, true);
    });

    await t.test('另一批先写入相同资料则跳过，资料冲突整批回滚', async () => {
      const firstBytes = workbook([
        { number: 2, values: ['0000000301', '甲同学', '2026', ''] },
        { number: 3, values: ['0000000302', '乙同学', '', ''] },
      ]);
      const first = await previewFile(firstBytes);
      const duplicate = await previewFile(firstBytes);
      const conflict = await previewRows([
        { number: 2, values: ['0000000301', '甲同学改名', '2026', ''] },
        { number: 3, values: ['0000000303', '丙同学', '', ''] },
      ]);
      assert.equal(first.status, 'ready');
      assert.equal(duplicate.status, 'ready');
      assert.equal(conflict.status, 'ready');

      assert.equal((await confirm(first)).data.created_count, 2);
      const replay = await confirm(duplicate);
      assert.equal(replay.status, 200);
      assert.equal(replay.data.created_count, 0);
      assert.equal(replay.data.skipped_count, 2);
      assert.equal(await db.student.count({ where: { student_no: '0000000301' } }), 1);

      const rejected = await confirm(conflict);
      assert.equal(rejected.status, 409);
      assert.equal(rejected.code, 'conflict');
      assert(rejected.details.some((detail) => detail.row === 2 && detail.code === 'profile_conflict'));
      assert.equal(await db.student.count({ where: { student_no: '0000000303' } }), 0);
      assert.equal(await db.account.count({ where: { username: '0000000303' } }), 0);
    });

    await t.test('同学号的独立账号在预览和确认时均提示账号占用', async () => {
      const student_no = '0000000399';
      const bytes = workbook([{ number: 2, values: [student_no, '账号重名', '', ''] }]);
      const ready = await previewFile(bytes);
      assert.equal(ready.status, 'ready');
      await db.account.create({ data: { username: student_no, display_name: '独立账号' } });
      const rejected = await confirm(ready);
      assert.equal(rejected.status, 409);
      assert.equal(rejected.details[0].code, 'username_conflict');
      const invalid = await previewFile(bytes);
      const preview = await readRows(invalid);
      assert.equal(preview.items[0].errors[0].code, 'username_conflict');
      assert.equal((await teacher.request('/admin/students/by-number/' + student_no)).status, 404);
    });

    await t.test('系统失败可按契约重试，invalid 与 committed 不允许重试', async () => {
      const batch = await previewRows([{ number: 2, values: ['0000000401', '丁同学', '', ''] }]);
      assert.equal(batch.status, 'ready');
      await db.studentImportBatch.update({
        where: { id: batch.id },
        data: { status: 'failed', error_message: '系统处理失败', version: { increment: 1 } },
      });
      const failed = await teacher.read(batchPath(batch));
      assert.equal(failed.status, 'failed');
      assert.equal(failed.error_message, '系统处理失败');
      const key = randomUUID();
      const retry = () => retryImport(failed, key);
      const blocked = await revokeWhileBlocked(db, (await teacher.read('/me')).account_id, 'reviewer',
        tx => tx.$executeRaw`SELECT id FROM student_import_batch WHERE id = ${batch.id}::uuid FOR UPDATE`, retry);
      assert.equal(blocked.status, 403);
      assert.equal((await waitImport(batch)).status, 'failed');
      const retried = await retry();
      assert.equal(retried.status, 202);
      assert.equal(retried.data.status, 'validating');
      assert.deepEqual(await retry(), retried);
      const ready = await waitImport(batch);
      assert.equal(ready.status, 'ready');
      assert.equal(ready.error_count, 0);

      const committed = await confirm(ready);
      assert.equal(committed.status, 200);
      const invalidBatch = await previewRows([{ number: 2, values: [num(1234567890), '错误学号', '', ''] }]);
      assert.equal(invalidBatch.status, 'invalid');
      for (const target of [committed.data, invalidBatch]) {
        const denied = await retryImport(target);
        assert.equal(denied.status, 409);
        assert.equal(denied.code, 'invalid_state');
      }

      await db.studentImportBatch.update({
        where: { id: batch.id },
        data: { status: 'failed', version: { increment: 1 } },
      });
      const current = await teacher.read(batchPath(batch));
      const stale = await retryImport({ ...current, version: current.version + 1 });
      assert.equal(stale.status, 409);
      assert.equal(stale.code, 'version_conflict');
      assert.equal((await retryImport(current)).status, 202);
      assert.equal((await waitImport(batch)).status, 'ready');
    });

    await t.test('学生档案列表支持筛选、分页且仅老师可读', async () => {
      const all = await teacher.read('/admin/students');
      assert(all.total >= 5);
      assert.equal(all.page, 1);
      assert.equal(all.page_size, 20);
      const byNo = await teacher.read('/admin/students?q=0000000201');
      assert.equal(byNo.total, 1);
      assert.equal(byNo.items[0].name, '陈一');
      assert.equal(byNo.items[0].status, 'inactive');
      const editPath = '/admin/students/by-number/0000000201';
      assert.deepEqual(await teacher.read(editPath), byNo.items[0]);
      assert.equal((await student.request(editPath)).status, 403);
      assert.equal((await teacher.request('/admin/students/by-number/201')).status, 422);
      const byName = await teacher.read('/admin/students?q=' + encodeURIComponent('陈二'));
      assert.equal(byName.total, 1);
      assert.equal(byName.items[0].student_no, '0000000202');
      assert.equal((await teacher.request('/admin/students?unknown=legacy')).status, 422);
      const grade = await teacher.read('/admin/students?grade=2026&page_size=100');
      assert(grade.grade_options.every((value) => /^[0-9]{4}$/.test(value)));
      const active = await teacher.read('/admin/students?status=active&page_size=100');
      assert(active.items.every((item) => item.status === 'active'));
      const inactive = await teacher.read('/admin/students?status=inactive');
      assert(inactive.items.some((item) => item.student_no === '0000000201'));
      const paged = await teacher.read('/admin/students?page_size=2&page=2');
      assert.equal(paged.items.length, 2);
      const ordered = all.items.map((item) => item.student_no);
      assert.deepEqual([...ordered].sort(), ordered);
      for (const query of ['?page=0', '?page_size=101', '?status=unknown', '?q=' + 'x'.repeat(101)])
        assert.equal((await teacher.request('/admin/students' + query)).status, 422);
      assert.equal((await student.request('/admin/students')).status, 403);
    });

    await t.test('SQL 注入文本按名单内容处理，不改变查询结构', async () => {
      const students = await db.student.count();
      const accounts = await db.account.count();
      const injected = workbook([
        {
          number: 2,
          values: ["0000000001' OR '1'='1", "注入姓名'); DROP TABLE student;--", '', ''],
        },
        {
          number: 3,
          values: ['0000000003', "x' OR 1=1 --", '', "0000000001' OR '1'='1"],
        },
      ]);
      const batch = await previewFile(injected, '注入.xlsx');
      assert.equal(batch.status, 'invalid');
      const preview = await readRows(batch);
      assert.equal(preview.items.length, 2);
      assert.equal(
        preview.items[0].raw_values.student_no,
        "0000000001' OR '1'='1",
      );
      assert(
        preview.items[0].errors.some((error) => error.field === 'student_no' && error.code === 'format'),
      );
      assert(preview.items[1].errors.some((error) => error.field === 'class_name'));
      // 表仍存在、数据量未变，说明注入文本没有进入 SQL 结构
      assert.equal(await db.student.count(), students);
      assert.equal(await db.account.count(), accounts);
      const byQuery = await teacher.request(
        '/admin/students?q=' + encodeURIComponent("' OR 1=1 --"),
      );
      assert.equal(byQuery.status, 200);
      assert.equal(byQuery.data.total, 0);
      const badFilter = await teacher.request(
        '/admin/students?unknown=' + encodeURIComponent("' OR 1=1 --"),
      );
      assert.equal(badFilter.status, 422);
      for (const bad of ["1' OR '1'='1", '1;DROP TABLE student']) {
        const response = await teacher.request(imports + '/' + encodeURIComponent(bad));
        assert.equal(response.status, 400);
      }
      assert.equal((await teacher.request('/admin/students')).status, 200);
    });

    await t.test('畸形或压缩炸弹式工作簿按结构错误快速拒绝，不退化为二次复杂度', async () => {
      const namespace =
        'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
      const rows = '<x:row>'.repeat(200_000);
      const cells = '<x:row r="1"><x:c r="A1" t="str"><x:v>学号</x:v></x:c>' +
        '<x:c r="A2"><x:c r="A3">'.repeat(200_000) + '</x:row>';
      for (const [name, data, message] of [
        ['畸形行', rows, /XML 结构不完整|工作簿/],
        ['畸形单元格', cells, /单元格地址与行号不一致/],
      ]) {
        const xml = '<?xml version="1.0" encoding="utf-8"?><x:worksheet ' + namespace +
          '><x:sheetData>' + data + '</x:sheetData></x:worksheet>';
        const bytes = buildWorkbook({ sheets: [{ name: '学生建档', xml }], prefix: true });
        const start = Date.now();
        const batch = await previewFile(bytes, name + '.xlsx');
        const elapsed = Date.now() - start;
        assert.equal(batch.status, 'invalid');
        assert.match(batch.error_message, message);
        assert.ok(elapsed < 5_000, name + '工作簿处理耗时 ' + elapsed + 'ms');
        assert.equal((await teacher.request(batchPath(batch))).status, 200);
      }
      assert.equal((await teacher.request('/admin/students')).status, 200);
    });

    await t.test('学院随名单导入、在档案中返回，并参与去重与冲突判定', async () => {
      const batch = await previewRows([
        {
          number: 2,
          values: ['0000001101', '学院甲', '2026', '0000001201', '信息与通信工程学院'],
        },
        { number: 3, values: ['0000001102', '学院乙', '', '', '计算机学院'] },
      ]);
      assert.equal(batch.status, 'ready');
      assert.equal(batch.created_count, 2);
      const preview = await readRows(batch);
      const rows = new Map(preview.items.map((row) => [row.row_number, row]));
      assert.equal(rows.get(2).college, '信息与通信工程学院');
      assert.equal(rows.get(3).college, '计算机学院');
      const committed = await confirm(batch);
      assert.equal(committed.status, 200);
      const stored = await db.student.findUniqueOrThrow({ where: { student_no: '0000001101' } });
      assert.equal(stored.college, '信息与通信工程学院');
      const listed = await teacher.read('/admin/students?q=0000001101');
      assert.equal(listed.items[0].college, '信息与通信工程学院');

      const newcomer = browser(base);
      validate('login_result', (await newcomer.signIn('0000001101', '001101', 'fresh-password9')).data);
      const complete = await newcomer.request('/me');
      assert.equal(complete.status, 200);
      assert.partialDeepStrictEqual(validate('profile', complete.data).student, {
        student_no: '0000001101', name: '学院甲', grade: '2026', class_name: '0000001201', college: '信息与通信工程学院',
      });

      const sparse = await student.request('/me');
      assert.equal(sparse.status, 200);
      assert.equal(sparse.data.student.student_no, '0000000001');
      for (const field of ['grade', 'class_name', 'college']) assert.equal(Object.hasOwn(sparse.data.student, field), false);
      validate('profile', sparse.data);

      const conflict = await previewRows([
        {
          number: 2,
          values: ['0000001103', '学院冲突', '2026', '0000001202', '信息与通信工程学院'],
        },
        {
          number: 3,
          values: ['0000001103', '学院冲突', '2026', '0000001202', '计算机学院'],
        },
      ]);
      assert.equal(conflict.status, 'invalid');
      assert.equal(conflict.error_count, 2);
      const conflictRows = await readRows(conflict);
      assert(
        conflictRows.items.every((row) =>
          row.errors.some((error) => error.code === 'duplicate_conflict'),
        ),
      );
    });

    await t.test('非法年级按原表行报错并拒绝确认', async () => {
      const badGrade = await previewRows([
        { number: 2, values: ['2026001902', '非法年级', '大一', ''] },
      ]);
      assert.equal(badGrade.status, 'invalid');
      const badRows = await readRows(badGrade);
      assert.equal(badRows.items[0].grade, undefined);
      assert.equal(badRows.items[0].raw_values.grade, '大一');
      assert(
        badRows.items[0].errors.some(
          (error) => error.field === 'grade' && error.code === 'format',
        ),
      );
      assert.equal((await confirm(badGrade)).status, 409);
    });

    await t.test('缺少学院列时新建不写学院，确认复核保留已有档案的学院', async () => {
      const existing = ['2026999101', '跨模板学生', '2026', '2026000101', '示例学院'];
      const newcomer = ['0000001401', '缺省学院学生', '2026', '0000001501'];
      const rows = [{ number: 2, values: existing }, { number: 3, values: newcomer }];

      const pending = await previewRows(rows, { includeCollege: false });
      assert.equal(pending.status, 'ready');
      assert.equal(pending.created_count, 2);
      const preview = (await readRows(pending)).items;
      assert.equal(preview.find(row => row.row_number === 2).raw_values.college, undefined);
      assert.equal(preview.find(row => row.row_number === 3).college, undefined);

      const full = await previewRows([rows[0]]);
      assert.equal((await confirm(full)).data.created_count, 1);
      const committed = await confirm(pending);
      assert.equal(committed.status, 200);
      assert.equal(committed.data.created_count, 1);
      assert.equal(committed.data.skipped_count, 1);
      const stored = async values => db.student.findUniqueOrThrow({ where: { student_no: values[0] } });
      assert.equal((await stored(existing)).college, '示例学院');
      assert.equal((await stored(newcomer)).college, null);

      const changed = await previewRows([{ number: 2, values: existing.slice(0, 4) }]);
      assert.equal(changed.status, 'invalid');
      assert.equal((await readRows(changed)).items[0].raw_values.college, '');
    });

    await t.test('旧预览缺少年级原始键时，确认仍复核已推导的年级', async () => {
      const studentNo = '2026999102';
      const row = [studentNo, '旧预览学生', '', '2026000101'];
      const uploadRows = values => previewRows([{ number: 2, values }], { includeCollege: false });
      const pending = await uploadRows(row);
      await db.studentImportRow.update({
        where: { batch_id_row_number: { batch_id: pending.id, row_number: 2 } },
        data: { raw_values: { student_no: studentNo, name: row[1], class_name: row[3] } },
      });
      const registered = await uploadRows([studentNo, row[1], '2025', row[3]]);
      assert.equal((await confirm(registered)).status, 200);
      const conflict = await confirm(pending);
      assert.equal(conflict.status, 409);
      assert(conflict.details.some(issue => issue.row === 2 && issue.code === 'profile_conflict'));
      assert.equal((await db.studentImportBatch.findUniqueOrThrow({ where: { id: pending.id } })).status, 'ready');
    });

    await t.test('年级缺省取学号前四位，统一保存为 YYYY 并支持年级筛选', async () => {
      const batch = await previewRows([
        {
          number: 2,
          values: ['2026123401', '年级缺省甲', '', '0000001801', '信息与通信工程学院'],
        },
        {
          number: 3,
          values: ['2025123402', '年级显式乙', '2025级', '', ''],
        },
      ]);
      assert.equal(batch.status, 'ready');
      const preview = await readRows(batch);
      const rows = new Map(preview.items.map((row) => [row.row_number, row]));
      assert.equal(rows.get(2).grade, '2026');
      assert.equal(rows.get(3).grade, '2025');
      const committed = await confirm(batch);
      assert.equal(committed.status, 200);
      const derived = await db.student.findUniqueOrThrow({ where: { student_no: '2026123401' } });
      assert.equal(derived.grade, '2026');
      const explicit = await db.student.findUniqueOrThrow({ where: { student_no: '2025123402' } });
      assert.equal(explicit.grade, '2025');

      const listed = await teacher.read('/admin/students?grade=2026&page_size=100');
      assert(listed.grade_options.includes('2026'));
      assert(listed.grade_options.includes('2025'));
      assert(listed.items.every((item) => item.grade === '2026'));
      assert(listed.items.some((item) => item.student_no === '2026123401'));
      const none = await teacher.read('/admin/students?grade=2001');
      assert.equal(none.total, 0);
      assert.deepEqual(none.grade_options, listed.grade_options);
      assert.deepEqual(none.grade_options, [...new Set(none.grade_options)].sort().reverse());
      assert.equal((await teacher.request('/admin/students?grade=26')).status, 422);
    });

    await t.test('表头按名称识别，列顺序不影响导入', async () => {
      const batch = await previewRows([
        { number: 2, values: ['0000001601', '乱序学生', '2026', '0000001701', '信息与通信工程学院'] },
      ], { columnOrder: ['学院', '班级', '年级', '姓名', '学号'] });
      assert.equal(batch.status, 'ready');
      const preview = await readRows(batch);
      const row = preview.items[0];
      assert.equal(row.student_no, '0000001601');
      assert.equal(row.name, '乱序学生');
      assert.equal(row.grade, '2026');
      assert.equal(row.class_name, '0000001701');
      assert.equal(row.college, '信息与通信工程学院');
      const committed = await confirm(batch);
      assert.equal(committed.status, 200);
      const stored = await db.student.findUniqueOrThrow({ where: { student_no: '0000001601' } });
      assert.equal(stored.college, '信息与通信工程学院');
    });

    await t.test('5,000 条非空数据行可校验，表格范围外与空行按规则处理', async () => {
      const rows = Array.from({ length: 5_000 }, (_, index) => ({
        number: index + 2,
        values: [String(8200000000 + index), '批量学生' + index, '', ''],
      }));
      const batch = await previewRows(rows, { dimension: 'A1:E201', tableRef: 'A1:E201' });
      assert.equal(batch.status, 'ready');
      assert.equal(batch.row_count, 5_000);
      assert.equal(batch.created_count, 5_000);
      assert.equal(batch.error_count, 0);
    });
    await t.test('鉴权与角色边界：仅有效教职工可读写，缓存回执也重新授权', async () => {
      const batch = await previewRows([{ number: 2, values: ['0000000701', '鉴权批次学生', '', ''] }]);

      // 匿名访问
      const anonymous = browser(base);
      for (const url of ['/admin/students', batchPath(batch), batchPath(batch) + '/rows'])
        assert.equal((await anonymous.request(url)).status, 401);
      assert.equal((await uploadRoster(anonymous, template)).status, 401);
      assert.equal((await anonymous.write('POST', batchPath(batch) + '/commit',
        { expected_version: 1, source_hash: batch.source_hash })).status, 401);

      // 首次改密未完成：会话守卫在文件解析前拦截
      const pendingNo = '0000000702';
      const pending = await previewRows([{ number: 2, values: [pendingNo, '待改密学生', '', ''] }]);
      assert.equal((await confirm(pending)).status, 200);
      const pendingStudent = browser(base);
      const pendingInitial = pendingNo.slice(-6);
      await pendingStudent.signIn(pendingNo, pendingInitial);
      const gated = await pendingStudent.request('/admin/students');
      assert.equal(gated.status, 403);
      assert.equal(gated.code, 'password_change_required');
      const gatedUpload = await uploadRoster(pendingStudent, template);
      assert.equal(gatedUpload.status, 403);
      assert.equal(gatedUpload.code, 'password_change_required');
      await pendingStudent.request('/auth/change-password', {
        method: 'POST',
        body: { current_password: pendingInitial, new_password: 'PendingPass123' },
      });
      await pendingStudent.request('/auth/csrf');
      const studentDenied = await pendingStudent.request('/admin/students');
      assert.equal(studentDenied.status, 403);
      assert.equal(studentDenied.code, 'forbidden');

      // 普通负责人不是教职工
      const organizer = await newSession('owner');
      assert.equal((await organizer.request('/admin/students')).status, 403);
      assert.equal((await uploadRoster(organizer, template)).status, 403);

      // CSRF：缺令牌或伪造令牌均拒绝；GET 不要求 CSRF
      for (const auth of [{ omitCsrf: true }, { csrfToken: 'forged-token' }]) {
        const denied = await teacher.request(batchPath(batch) + '/commit', {
          method: 'POST', body: commitBody(batch), key: randomUUID(), ...auth,
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.code, 'forbidden');
      }
      assert.equal((await uploadRoster(teacher, template, '名单.xlsx', { omitCsrf: true })).status, 403);
      assert.equal((await teacher.request('/admin/students')).status, 200);

      // 角色过期：读接口拒绝；同一幂等键的已成功回执也必须重新授权
      const replayBatch = await previewRows([
        { number: 2, values: ['0000000703', '回放学生甲', '', ''] },
        { number: 3, values: ['0000000704', '回放学生乙', '', ''] },
      ]);
      const commitKey = randomUUID();
      const committed = await confirm(replayBatch, commitKey);
      assert.equal(committed.status, 200);
      const teacherAccount = await db.account.findUniqueOrThrow({
        where: { username: 'demo.teacher' },
      });
      const grant = { account_id_role: { account_id: teacherAccount.id, role: 'reviewer' } };
      await db.roleGrant.update({
        where: grant,
        data: { expires_at: new Date(Date.now() - 1_000) },
      });
      try {
        assert.equal((await teacher.request('/admin/students')).status, 403);
        assert.equal((await upload(template)).status, 403);
        const replay = await confirm(replayBatch, commitKey);
        assert.equal(replay.status, 403);
        assert.equal(replay.code, 'forbidden');
      } finally {
        await db.roleGrant.update({ where: grant, data: { expires_at: null } });
      }
      const replay = await confirm(replayBatch, commitKey);
      assert.deepEqual(replay, committed);

      // 技术管理员同样获准
      const tech = await newSession('admin');
      assert.equal((await tech.request('/admin/students')).status, 200);
      assert.equal((await tech.request(batchPath(replayBatch))).status, 200);

      // 退出后会话立即失效
      const leaving = browser(base);
      await leaving.signIn('0000000001', studentPassword);
      assert.equal((await leaving.request('/auth/logout', { method: 'POST' })).status, 200);
      assert.equal((await leaving.request('/admin/students')).status, 401);
    });

    await t.test('租约被另一实例接管后旧校验的失败回写不能覆盖就绪状态', async () => {
      const cpu = app.get(WorkbookCpu), originalRun = cpu.run.bind(cpu);
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      let second;
      cpu.run = async (kind, ...args) => {
        if (kind !== 'student') return originalRun(kind, ...args);
        entered.resolve();
        await release.promise;
        throw new Error('模拟旧认领的失败');
      };
      try {
        const accepted = await upload(workbook([{ number: 2, values: ['0000000911', '认领复核学生', '', ''] }]));
        assert.equal(accepted.status, 202);
        await entered.promise;
        const id = accepted.data.id;
        const waiting = await Promise.all([2, 3].map(n => upload(workbook([
          { number: 2, values: ['000000093' + n, '排队学生' + n, '', ''] },
        ]))));
        assert.ok(waiting.every(response => response.status === 202));
        second = await createApp();
        await second.listen(0, '127.0.0.1');
        const queue = second.get(StudentImportService).queue;
        await queue.wake();
        assert.equal(await db.studentImportBatch.count({ where: { status: 'validating', validation_lease_until: { gt: new Date() } } }), 1);
        for (const response of waiting) {
          const next = await db.studentImportBatch.findUniqueOrThrow({ where: { id: response.data.id } });
          assert.equal(next.validation_lease_until, null);
          assert.equal(next.status, 'validating');
        }
        await db.studentImportBatch.update({ where: { id }, data: { validation_lease_until: new Date(Date.now() - 1000) } });
        await queue.wake();
        for (const response of waiting) assert.equal((await waitImport(response.data)).status, 'ready');
        const ready = await waitImport(accepted.data);
        assert.equal(ready.status, 'ready');
        release.resolve();
        await second.close();
        second = undefined;
        const final = await db.studentImportBatch.findUniqueOrThrow({ where: { id } });
        assert.equal(final.status, 'ready');
        assert.equal(final.validation_lease_until, null);
        assert.equal(await db.studentImportRow.count({ where: { batch_id: id } }), 1);
      } finally {
        release.resolve(); cpu.run = originalRun; await second?.close();
      }
    });

    await t.test('服务启动时恢复已受理但未完成校验的批次', async () => {
      const stuck = await pendingImport(db, '0000000901', '重启恢复学生', '重启恢复.xlsx', new Date(Date.now() + 60_000));
      const recoveryApp = await createApp();
      await recoveryApp.listen(0, '127.0.0.1');
      try {
        const leased = await db.studentImportBatch.findUniqueOrThrow({ where: { id: stuck.id } });
        assert.equal(leased.status, 'validating');
        assert.equal(leased.version, stuck.version);
        await db.studentImportBatch.update({ where: { id: stuck.id }, data: { validation_lease_until: new Date(Date.now() - 1000) } });
        const recovered = await waitImport(stuck);
        assert.equal(recovered.status, 'ready');
        assert.equal(recovered.created_count, 1);
        const committed = await confirm(recovered);
        assert.equal(committed.status, 200);
        assert.equal(committed.data.status, 'committed');
      } finally {
        await recoveryApp.close();
      }
    });

    await t.test('已有 5,000 份档案时，下一批建档的学生能首次登录并报名', async () => {
      const existing = await db.student.count();
      await seedStudents(db, Array.from({ length: 5_000 - existing }, (_, index) => ({
        username: String(8600000000 + index), display_name: '容量样本' + index,
      })), { grantRole: true });
      assert.equal(await db.student.count(), 5_000);

      const studentNo = '8700005001';
      const batch = await previewRows([{ number: 2, values: [studentNo, '新增学生', '', ''] }]);
      assert.equal(batch.status, 'ready');
      const committed = await confirm(batch);
      assert.equal(committed.status, 200);
      assert.equal(committed.data.created_count, 1);
      assert.equal(await db.student.count(), 5_001);

      const newcomer = browser(base);
      await newcomer.signIn(studentNo, studentNo.slice(-6), 'test-' + randomUUID());
      const detail = await newcomer.request('/activities/' + sample.id);
      assert.equal(detail.status, 200);
      assert.equal(detail.data.registration_phase, 'open');
      const submitted = await newcomer.write('POST', '/activities/' + sample.id + '/registrations',
        { published_revision: detail.data.published_revision });
      assert.equal(submitted.status, 201);
      const stored = await db.registration.findUniqueOrThrow({
        where: { id: submitted.data.items[0].id }, include: { student: true, history: true },
      });
      assert.equal(stored.activity_id, sample.id);
      assert.equal(stored.student.student_no, studentNo);
      assert.equal(stored.status, 'submitted');
      assert.deepEqual(stored.history.map(h => h.status), ['submitted']);
    });

  }, ['teacher', 'student']);
});

test('正常停机等候在途校验保存后才断开数据库', async t => {
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: randomUUID() });
  const db = new Database();
  const other = await createApp(), database = other.get(Database), cpu = other.get(WorkbookCpu);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), order = [];
  const run = cpu.run.bind(cpu), disconnect = database.$disconnect.bind(database);
  cpu.run = async (...args) => {
    entered.resolve(); await release.promise;
    return run(...args);
  };
  database.$disconnect = async () => { order.push('disconnect'); await disconnect(); };
  const batch = await pendingImport(db, '0000000921', '停机核对学生', '停机.xlsx');
  let closing;
  try {
    await other.listen(0, '127.0.0.1');
    await entered.promise;
    closing = other.close();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(order, []);
    release.resolve();
    await closing;
    assert.deepEqual(order, ['disconnect']);
    assert.equal((await db.studentImportBatch.findUniqueOrThrow({ where: { id: batch.id } })).status, 'ready');
  } finally { release.resolve(); await (closing ?? other.close()); await db.$disconnect(); }
});
