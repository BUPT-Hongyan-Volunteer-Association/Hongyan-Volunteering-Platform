import test from 'node:test';
import assert from 'node:assert/strict';
import { seedStudents } from './prepare-test-database.mjs';
import { checkHourPages } from './hour-pages-fixture.mjs';
import { checkStudentImportPages, checkProfileCorrectionPages } from './student-import-pages-fixture.mjs';
import { checkLedgerPages } from './hour-ledger-pages.mjs';

import { withPages } from './page-environment.mjs';

test('建档、时长导入与账务办理', { timeout: 10 * 60_000 }, async t => {
  await withPages(t, async pages => {
    const { teacher, admin, db } = pages;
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

    // 学生档案和时长汇总分别在这份名单上验证跨页勾选。
    const students = await seedStudents(db, Array.from({ length: 22 }, (_, index) => ({
      username: '0000008' + String(index).padStart(3, '0'), display_name: '勾选学生' + String(index).padStart(2, '0'),
      password_hash: 'fixture', must_change_password: false,
    })), { grantRole: true });
    await t.test('老师从后台导入学生名单并在学生档案中查到新学生', () => checkStudentImportPages(pages));
    await t.test('审核员从冲突行修正档案、复核另一窗口的修改并重传，源表矛盾仅改文件', () =>
      checkProfileCorrectionPages(pages));
    await t.test('负责人上传并逐行核对时长、下载报告、修正重传和原批重试', () => checkHourPages(pages));
    await t.test('四个账号完成真实送审、入账、错账修复和分别结案，逐行审核跨页保留意见', () =>
      checkLedgerPages(pages, students));
  }, ['student', 'owner', 'helper', 'teacher']);
});
