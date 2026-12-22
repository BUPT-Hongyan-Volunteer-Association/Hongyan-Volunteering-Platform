import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export const demoPeople = {
  student: { username: '0000000001', name: '体验学生', roles: ['student'] },
  owner: { username: '0000000002', name: '同学甲', roles: ['student', 'organizer'] },
  applicant: { username: '0000000003', name: '同学乙', roles: ['student', 'organizer'] },
  helper: { username: '0000000004', name: '同学丙', roles: ['student', 'organizer'] },
  teacher: { username: 'demo.teacher', name: '独立审核员', label: '老师审核员', roles: ['reviewer'] },
  dual: { username: 'demo.dual', name: '兼任审核员', roles: ['reviewer', 'organizer'] },
  admin: { username: 'demo.admin', name: '合成技术管理员', label: '技术管理员', roles: ['tech_admin'] },
};

export function accountArea(id, account) {
  if (account.admin) return 'admin';
  if (account.area === 'student' || account.area === 'organizer') return account.area;
  return Object.values(demoPeople).find(p => p.username === id)?.roles.includes('organizer') ? 'organizer' : 'student';
}

export function readAccounts(directory, env) {
  const config = new URL('demo-logins.json', directory);
  let accounts;
  try {
    accounts = JSON.parse(readFileSync(config, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const existing = accounts !== undefined;
  if (existing && (!env.DEMO_ADMIN_PASSWORD || Object.hasOwn(accounts, demoPeople.admin.username)))
    return accounts;
  if (!existing && !env.DEMO_STAFF_PASSWORD)
    throw Error('请设置建种时使用的 DEMO_STAFF_PASSWORD 后重新启动');
  accounts ??= {};
  for (const person of existing ? [demoPeople.admin] : Object.values(demoPeople)) {
    const admin = !person.roles.includes('student');
    const password = person === demoPeople.admin ? env.DEMO_ADMIN_PASSWORD
      : admin ? env.DEMO_STAFF_PASSWORD : 'T1' + randomUUID();
    if (password) accounts[person.username] = { label: person.label ?? person.name, admin, password };
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = new URL('demo-logins.' + randomUUID() + '.tmp', directory);
  try {
    writeFileSync(temporary, JSON.stringify(accounts, null, 2), { mode: 0o600, flag: 'wx' });
    if (existing) renameSync(temporary, config);
    else linkSync(temporary, config);
  } finally {
    rmSync(temporary, { force: true });
  }
  return accounts;
}
