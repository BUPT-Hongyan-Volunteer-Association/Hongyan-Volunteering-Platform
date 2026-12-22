import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from './generated/prisma/client.js';

// 查询权限范围、总数与分页记录时共用一个数据库快照。写事务仍按各业务的锁顺序执行。
export const readSnapshot = { isolationLevel: 'RepeatableRead' } as const;

export const trialName = /^hy_trial_[a-z0-9_]+$/;
export async function databaseTarget(tx: Tx) {
  const [target] = await tx.$queryRaw<{ name: string; marked: boolean; local: boolean; standard: boolean }[]>`
    SELECT datname::text AS name, current_schema() = 'public' AS standard,
      COALESCE(shobj_description(oid, 'pg_database') = 'hongyan:trial', false) AS marked,
      inet_server_addr() IN ('127.0.0.1', '::1') AS local
    FROM pg_database WHERE datname = current_database()`;
  const trial = target.marked && target.standard && trialName.test(target.name);
  if (!trial && (target.marked || target.name.startsWith('hy_trial_')))
    throw new Error('实际连接的库名、标记或模式不符合指定测试库');
  return { name: target.name, local: target.local, trial };
}

@Injectable()
export class Database extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  trial = false;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('需要配置 DATABASE_URL');
    // PrismaPg encodes Date parameters as UTC wall time and decodes timestamptz as UTC.
    const url = new URL(connectionString);
    const options = url.searchParams.get('options');
    url.searchParams.set('options', [options, '-c TimeZone=UTC'].filter(Boolean).join(' '));
    // Prisma 会并发读取同一事务内的关联项。由 pg 按发送顺序收取结果，保留原事务与锁。
    super({ adapter: new PrismaPg({ connectionString: url.toString(), pipeline: true }) });
  }

  async onModuleInit() {
    // 实际连接决定登录横幅和导出标识，直接启动 API 也不会把试用库当成普通库。
    this.trial = (await databaseTarget(this)).trial;
  }

  async onApplicationShutdown() {
    await this.$disconnect();
  }
}

export type Tx = Prisma.TransactionClient;
export const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));

export function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
