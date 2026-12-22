import { Injectable, SetMetadata, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Profile } from '@hongyan/contracts/types';
import { collectReads } from '../collect-reads.js';
import { Database, readSnapshot } from '../database.js';
import { BusinessError, denied, expired } from '../http.js';
import { studentView } from '../students/student-profile.js';
import { cookieHash } from './session.service.js';
import { staff, validRoleAt } from './account-access.js';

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

function actorFields(now: Date) {
  return {
    id: true,
    active: true,
    username: true,
    display_name: true,
    must_change_password: true,
    student: true,
    roles: { where: validRoleAt(now), select: { role: true } },
  } as const;
}

// 后台账号和学生建档均须在上传文件解析前检查身份。
@Injectable()
export class StaffGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const { actor } = context.switchToHttp().getRequest<SessionRequest>();
    if (!staff(actor)) denied();
    return true;
  }
}

@Injectable()
export class SessionGuard implements CanActivate {
  // 同一入口同轮到达的只读请求可一起查库。逐一用原会话摘要匹配，避免混用改密或撤权前后的数据。
  private readonly readAccounts = collectReads(async (_handler: ReturnType<ExecutionContext['getHandler']>, hashes) => {
    const sessions = await this.db.$transaction(tx => {
      const now = new Date();
      return tx.httpSession.findMany({
        where: { id_hash: { in: hashes }, expires_at: { gt: now } },
        select: { id_hash: true, account: { select: actorFields(now) } },
      });
    }, readSnapshot);
    return new Map(sessions.map(s => [s.id_hash, s.account]));
  });

  constructor(
    private db: Database,
    private reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const handler = ctx.getHandler();
    const mode = this.reflector.get<string>('session_access', handler);
    if (mode === 'anonymous') return true;
    const req = ctx.switchToHttp().getRequest<SessionRequest>();
    req.sessionHash = cookieHash(req.headers.cookie);
    let account;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      account = (await this.readAccounts(handler, req.sessionHash)).get(req.sessionHash);
    } else {
      const session = await this.db.$transaction(tx => {
        const now = new Date();
        return tx.httpSession.findUnique({
          where: { id_hash: req.sessionHash, expires_at: { gt: now } },
          select: { csrf_token: true, account: { select: actorFields(now) } },
        });
      }, readSnapshot);
      if (!session) expired();
      if (session.csrf_token !== req.get('X-CSRF-Token'))
        throw new BusinessError(403, 'forbidden', '会话校验失败，请重新核对后重试', [
          { field: 'csrf_token', code: 'forbidden', message: '当前页面的会话校验凭据已失效' },
        ]);
      if (mode === 'login') return true;
      account = session.account;
    }
    if (!account?.active) expired();
    if (account.must_change_password && mode !== 'limited')
      throw new BusinessError(403, 'password_change_required', '首次登录请先修改密码');
    req.actor = {
      account_id: account.id,
      username: account.username,
      display_name: account.display_name,
      roles: account.roles.map((g) => g.role),
      must_change_password: account.must_change_password,
      ...(account.student && { student: studentView({ ...account.student, account }) }),
    };
    return true;
  }
}
