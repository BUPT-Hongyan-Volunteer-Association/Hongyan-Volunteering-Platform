import { maxLength } from '@hongyan/contracts/fields';
import type { Tx } from '../database.js';
import { Prisma, type Role } from '../generated/prisma/client.js';
import { BusinessError } from '../http.js';
import type { Actor } from './session.guard.js';

// 登录框是单行输入，maxlength 按 UTF-16 计数。建号时也要保证能在该输入框完整录入。
export function validLoginName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxLength.login_request.username && !!value.trim() && !/[\r\n]/.test(value);
}

export function validRoleAt(now: Date): Prisma.RoleGrantWhereInput {
  return { OR: [{ expires_at: null }, { expires_at: { gt: now } }] };
}

export const staff = (a: Actor) => a.roles.includes('reviewer') || a.roles.includes('tech_admin');
export const eligibleOrganizer = (now: Date): Prisma.AccountWhereInput => ({
  active: true, password_hash: { not: null }, roles: { some: { role: 'organizer', ...validRoleAt(now) } },
});

export function excludedAccountRoles(actor: Actor): Role[] {
  return actor.roles.includes('tech_admin') ? [] : ['reviewer', 'tech_admin'];
}

export function managedAccountScope(actor: Actor): Prisma.AccountWhereInput {
  const excluded = excludedAccountRoles(actor);
  return excluded.length ? {
    student: { isNot: null },
    roles: { none: { role: { in: excluded } } },
  } : {};
}

export const permanentAdmins = Prisma.sql`
  SELECT a.id FROM account a JOIN role_grant g ON g.account_id = a.id
  WHERE a.active AND a.password_hash ~ '^[^:]+:[0-9a-fA-F]{128}$'
    AND g.role = 'tech_admin' AND g.expires_at IS NULL`;

// Call before the change, with the target account already locked by Workflow.
export async function guardPermanentAdminLoss(tx: Tx, accountId: string) {
  const locked = await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended('account:permanent-tech-admin', 0))
    FROM (${permanentAdmins}) admins WHERE admins.id = ${accountId}::uuid`;
  if (locked === 0) return;
  // A separate statement sees the outcome of the preceding lock holder.
  const [result] = await tx.$queryRaw<{ available: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM (${permanentAdmins}) admins WHERE admins.id <> ${accountId}::uuid) AS available`;
  if (!result.available) throw new BusinessError(409, 'invalid_state', '须保留至少一个可登录且角色长期有效的技术管理员');
}
