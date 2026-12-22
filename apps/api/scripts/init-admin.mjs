import { readFileSync } from 'node:fs';
import { audit } from '../dist/audit.js';
import { validLoginName } from '../dist/auth/account-access.js';
import { hashPassword } from '../dist/auth/password.js';
import { Database } from '../dist/database.js';
import { issues } from '../dist/validation.js';

const [username, display_name] = process.argv.slice(2).map(value => value.trim());
const role = 'tech_admin', reason = '控制台初始化首位技术管理员';
if (process.argv.length !== 4 || !validLoginName(username) || issues('staff_account_input', { username, display_name, role, reason }).length)
  throw Error('请提供登录账号和姓名');
if (process.stdin.isTTY) throw Error('请从标准输入传入临时凭证，勿将凭证写在命令行上');
const temporary_password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (issues('credential_reset', { expected_version: 1, temporary_password, reason }).length)
  throw Error('临时凭证须为 24–128 个可见 ASCII 字符，包含英文字母和数字');
const password_hash = await hashPassword(temporary_password);
const db = new Database();
try {
  await db.$transaction(async tx => {
    await tx.$executeRaw`LOCK TABLE account IN SHARE ROW EXCLUSIVE MODE`;
    if (await tx.account.count()) throw Error('仅可在空账号库初始化首位技术管理员');
    const { id } = await tx.account.create({
      data: { username, display_name, password_hash, must_change_password: true, roles: { create: { role } } },
      select: { id: true },
    });
    await audit(tx, { actor_id: id, action: 'initialize_tech_admin', resource_type: 'account', resource_id: id,
      reason, before: { exists: false }, after: { status: 'active', credential_pending: false, roles: [{ role }] } });
  });
  console.log('首位技术管理员已创建，请在后台首次登录时改密');
} finally {
  await db.$disconnect();
}
