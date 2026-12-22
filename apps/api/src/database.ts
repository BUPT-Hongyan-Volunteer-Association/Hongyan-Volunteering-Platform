import { Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from './generated/prisma/client.js';

// 查询权限范围、总数与分页记录时共用一个数据库快照。写事务仍按各业务的锁顺序执行。
export const readSnapshot = { isolationLevel: 'RepeatableRead' } as const;

@Injectable()
export class Database extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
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
    // 首条查询建立真实连接，不让仅创建了连接池的进程提前监听端口。
    await this.$queryRaw`SELECT 1`;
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
