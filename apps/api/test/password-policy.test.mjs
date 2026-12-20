import test from 'node:test';
import assert from 'node:assert/strict';
import { isWeakPassword, samePassword, weakPasswordMessage } from '../dist/auth/password-policy.js';

const owner = { username: '2023123456', display_name: '张三', student_no: '2023123456' };
const stranger = { username: 'other-user', display_name: '李四', student_no: '9999999999' };

test('弱密码规则拒绝常见词、可预测串和当前账号信息', () => {
  for (const password of [
    'Password123', 'P@ssw0rd!', 'p@ssw0rd2024', 'abc12345', '123456abc', 'woaini1314',
    'aaaa1111', 'abcabcabc', 'a1b2c3d4', 'qwerty123', '11223344',
  ]) assert.equal(isWeakPassword(password, owner), true, password);
  for (const password of ['2023123456a', 'Xy9!2023123456', 'Xy9!123456', '张三Ab9'])
    assert.equal(isWeakPassword(password, owner), true, password);
  for (const password of ['X9k2m7Pq', 'm7Qv2#Lk', 'N7k2Pq9x', 'Volunteer-2026', 'PendingPass123'])
    assert.equal(isWeakPassword(password, owner), false, password);
});

test('账号信息只按当前账号匹配，强密码仍可用', () => {
  assert.equal(isWeakPassword('Xy9!2023123456', stranger), false);
  assert.equal(isWeakPassword('X9k2m7Pq', owner), false);
  assert.equal(isWeakPassword('X9k2m7Pq', stranger), false);
  assert.equal(weakPasswordMessage.includes('常见'), true);
});

test('比较新旧密码时忽略大小写和全角半角差异', () => {
  assert.equal(samePassword('Abc12345', 'abc12345'), true);
  assert.equal(samePassword('Ａｂｃ１２３４５', 'abc12345'), true);
  assert.equal(samePassword('Abc12345', 'Abc12346'), false);
});
