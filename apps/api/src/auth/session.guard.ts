import { Injectable, SetMetadata, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Profile } from '@hongyan/contracts/types';
import { Database } from '../database.js';
import { BusinessError, denied, expired } from '../http.js';
import { studentView } from '../students/student-profile.js';
import { cookieHash } from './session.service.js';
import { validRoleAt } from './account-access.js';

export const SessionAccess = (mode: 'anonymous' | 'limited' | 'login') =>
  SetMetadata('session_access', mode);
export type Actor = Profile;
export function optionalStudentId(actor: Actor) {
  return actor.roles.some(role => role === 'student' || role === 'organizer') ? actor.student?.id : undefined;
}
export function studentId(actor: Actor) {
  const id = optionalStudentId(actor);
  if (!id) denied();
  return id;
}

export interface SessionRequest extends Request {
  actor: Actor;
  sessionHash: string;
  receivedAt: Date;
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private db: Database,
    private reflector: Reflector,
  ) {}
  async canActivate(ctx: ExecutionContext) {
    const mode = this.reflector.get<string>('session_access', ctx.getHandler());
    if (mode === 'anonymous') return true;
    const req = ctx.switchToHttp().getRequest<SessionRequest>();
    const now = new Date();
    req.sessionHash = cookieHash(req.headers.cookie);
    const where = { id_hash: req.sessionHash, expires_at: { gt: now } };
    const select = {
      id: true,
      active: true,
      username: true,
      display_name: true,
      must_change_password: true,
      student: true,
      roles: { where: validRoleAt(now), select: { role: true } },
    } as const;
    let a;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      a = await this.db.account.findFirst({ where: { sessions: { some: where } }, select });
    } else {
      const session = await this.db.httpSession.findUnique({
        where, select: { csrf_token: true, account: { select } },
      });
      if (!session) expired();
      if (session.csrf_token !== req.get('X-CSRF-Token'))
        throw new BusinessError(403, 'forbidden', '会话校验失败，请重新核对后重试', [
          { field: 'csrf_token', code: 'forbidden', message: '当前页面的会话校验凭据已失效' },
        ]);
      if (mode === 'login') return true;
      a = session.account;
    }
    if (!a?.active) expired();
    if (a.must_change_password && mode !== 'limited')
      throw new BusinessError(403, 'password_change_required', '首次登录请先修改密码');
    req.actor = {
      account_id: a.id,
      username: a.username,
      display_name: a.display_name,
      roles: a.roles.map((g) => g.role),
      must_change_password: a.must_change_password,
      ...(a.student && { student: studentView({ ...a.student, account: a }) }),
    };
    return true;
  }
}
