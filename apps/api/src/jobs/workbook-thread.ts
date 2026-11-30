import { parentPort } from 'node:worker_threads';
import { BusinessError } from '../http.js';
import { workbookTasks } from './workbook-tasks.js';

parentPort!.on('message', async ({ kind, args }: { kind: keyof typeof workbookTasks; args: unknown[] }) => {
  try {
    const value = await Reflect.apply(workbookTasks[kind], undefined, args);
    parentPort!.postMessage({ value });
  } catch (error) {
    if (error instanceof BusinessError) parentPort!.postMessage({ status: error.getStatus(), body: error.getResponse() });
    else parentPort!.postMessage({ failed: true });
  }
});
