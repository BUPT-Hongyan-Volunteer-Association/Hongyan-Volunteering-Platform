import { parseImportWorkbook } from '../students/import.js';
import { parseHourWorkbook } from '../hours/workbook.js';
import { evidenceContentType } from '../hours/evidence-format.js';
import { errorWorkbook } from '../hours/error-report.js';
import { exportRows } from '../exports/row-file.js';
import { exportWorkbook, type ExportSheet } from '../workbook.js';

// Structured cloning turns Buffer into Uint8Array. Recreate the parser's Buffer in the worker.
export const workbookTasks = {
  student: (bytes: Uint8Array) => parseImportWorkbook(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  hours: (name: string, bytes: Uint8Array) => parseHourWorkbook(name, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
  evidence: (name: string, bytes: Uint8Array, type: string) =>
    evidenceContentType(name, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), type),
  errorReport: errorWorkbook,
  export: (sheet: ExportSheet, fd?: number) => exportWorkbook(sheet, fd === undefined ? sheet.rows : exportRows(fd)),
};
export type WorkbookTasks = typeof workbookTasks;
