import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import { BusinessError } from '../http.js';
import type { WorkbookTasks } from './workbook-thread.js';

@Injectable()
export class WorkbookCpu implements OnApplicationShutdown {
  private thread?: Worker;
  private queue = Promise.resolve();
  private evidence = 0;
  private reject?: (error: Error) => void;

  run<K extends keyof WorkbookTasks>(kind: K, ...args: Parameters<WorkbookTasks[K]>): Promise<Awaited<ReturnType<WorkbookTasks[K]>>> {
    // The database workers each submit at most one task. Bound the additional interactive
    // evidence requests (each at most 5 MiB) before copying their buffers to the worker.
    if (kind === 'evidence' && this.evidence >= 4)
      throw new BusinessError(429, 'rate_limited', '附件正在校验，请稍后重试');
    if (kind === 'evidence') this.evidence++;
    const task = this.queue.then(() => this.execute<Awaited<ReturnType<WorkbookTasks[K]>>>(kind, args));
    this.queue = task.then(() => {}, () => {});
    return task.finally(() => { if (kind === 'evidence') this.evidence--; });
  }

  private execute<T>(kind: keyof WorkbookTasks, args: unknown[]): Promise<T> {
    if (!this.thread) {
      const worker = new Worker(new URL('./workbook-thread.js', import.meta.url));
      const lost = () => {
        if (this.thread !== worker) return;
        this.thread = undefined;
        this.reject?.(new Error('文件处理线程已退出'));
        this.reject = undefined;
      };
      worker.on('error', lost);
      worker.on('exit', lost);
      this.thread = worker;
    }
    const worker = this.thread;
    return new Promise<T>((resolve, reject) => {
      this.reject = reject;
      worker.once('message', message => {
        this.reject = undefined;
        if (message.body) reject(new BusinessError(message.status, message.body.code, message.body.message, message.body.details));
        else if (message.failed) reject(new Error('文件处理失败'));
        else resolve(message.value);
      });
      worker.postMessage({ kind, args });
    });
  }

  async onApplicationShutdown() {
    await this.queue;
    await this.thread?.terminate();
  }
}
