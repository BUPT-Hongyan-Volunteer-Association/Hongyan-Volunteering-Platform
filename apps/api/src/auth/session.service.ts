import { createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit, type OnModuleDestroy } from '@nestjs/common';
import { parse } from 'cookie';
import type { Response } from 'express';
import { Database } from '../database.js';

const cookieName = 'volunteer_session';
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/v1' } as const;
export function clearCookie(res: Response) {
  res.clearCookie(cookieName, cookieOptions);
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const cookieHash = (header?: string) => hash(parse(header ?? '')[cookieName] ?? '');

export function issueSession(account_id?: string) {
  const value = randomBytes(32).toString('base64url');
  return {
    value,
    data: {
      id_hash: hash(value),
      account_id,
      csrf_token: randomBytes(32).toString('base64url'),
      expires_at: new Date(Date.now() + 30 * 60_000),
    },
  };
}
export function setCookie(res: Response, issued: ReturnType<typeof issueSession>) {
  res.cookie(cookieName, issued.value, { ...cookieOptions, expires: issued.data.expires_at });
}

@Injectable()
export class SessionService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;
  onModuleInit() {
    this.timer = setInterval(() => {
      void this.cleanupExpired().catch(error => Logger.error({ worker: 'session-cleanup', error: error.name }));
    }, 60000);
    this.timer.unref();
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.active;
  }
  cleanupExpired() {
    if (this.stopped) return Promise.resolve();
    return this.active ??= this.cleanup().finally(() => { this.active = undefined; });
  }
  private async cleanup() {
    const start = performance.now();
    for (let batch = 0; batch < 10 && !this.stopped; batch++) {
      const [sessions, windows] = await this.db.$transaction([
        this.db.$executeRaw`DELETE FROM http_session WHERE id_hash IN (
          SELECT id_hash FROM http_session WHERE expires_at <= CURRENT_TIMESTAMP
          ORDER BY expires_at,id_hash LIMIT 500 FOR UPDATE SKIP LOCKED)`,
        this.db.$executeRaw`DELETE FROM login_window WHERE key IN (
          SELECT key FROM login_window WHERE expires_at <= CURRENT_TIMESTAMP
          ORDER BY expires_at,key LIMIT 500 FOR UPDATE SKIP LOCKED)`,
      ]);
      if ((sessions < 500 && windows < 500) || performance.now()-start >= 250) return;
    }
  }

  constructor(private readonly db: Database) {}
  async open(header: string | undefined, res: Response) {
    const session = await this.db.httpSession.findUnique({
      where: { id_hash: cookieHash(header), expires_at: { gt: new Date() } },
      select: { csrf_token: true, expires_at: true },
    });
    if (session) return session;
    const issued = issueSession();
    await this.db.httpSession.create({ data: issued.data });
    setCookie(res, issued);
    return issued.data;
  }
}
