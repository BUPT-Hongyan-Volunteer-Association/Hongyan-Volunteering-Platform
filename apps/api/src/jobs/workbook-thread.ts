import { parentPort } from 'node:worker_threads';
import { BusinessError } from '../http.js';
import { parseImportWorkbook } from '../students/import.js';
import { errorWorkbook, parseHourWorkbook } from '../hours/workbook.js';
import { evidenceContentType } from '../hours/evidence-format.js';
import { exportRows } from '../exports/row-file.js';
import { exportWorkbook, type ExportSheet } from '../workbook.js';

// Structured cloning turns Buffer into Uint8Array. Recreate the parser's Buffer in the worker.
const workbookTasks = {
  student: (bytes: Uint8Array) => parseImportWorkbook(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  hours: (name: string, bytes: Uint8Array) => parseHourWorkbook(name, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  evidence: (name: string, bytes: Uint8Array, type: string) =>
    evidenceContentType(name, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), type),
  errorReport: errorWorkbook,
  export: (sheet: ExportSheet, fd?: number) => exportWorkbook(sheet, fd === undefined ? sheet.rows : exportRows(fd)),
};
export type WorkbookTasks = typeof workbookTasks;

parentPort!.on('message', async ({ kind, args }: { kind: keyof typeof workbookTasks; args: unknown[] }) => {
  try {
    const value = await Reflect.apply(workbookTasks[kind], undefined, args);
    parentPort!.postMessage({ value });
  } catch (error) {
    if (error instanceof BusinessError) parentPort!.postMessage({ status: error.getStatus(), body: error.getResponse() });
    else parentPort!.postMessage({ failed: true });
  }
});
