import { mkdtemp, open, rm, unlink, type FileHandle } from 'node:fs/promises';
import { readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { ExportCell } from '../workbook.js';

// Only an open descriptor survives while the snapshot is being encoded. A process crash
// releases this private intermediate file along with its descriptor.
export async function withExportRows<T>(work: (file: FileHandle) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'hy-export-'));
  const path = join(dir, 'rows');
  let file: FileHandle | undefined;
  try {
    file = await open(path, 'wx+', 0o600);
    await unlink(path);
    return await work(file);
  } finally {
    try { await file?.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
}

export async function writeExportRows(file: FileHandle, rows: ExportCell[][]) {
  if (!rows.length) return;
  const chunk = serialize(rows);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(chunk.length);
  await file.writeFile(size);
  await file.writeFile(chunk);
}

export function* exportRows(fd: number): Generator<ExportCell[]> {
  let position = 0;
  function fill(buffer: Buffer, allowEnd = false) {
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, position);
      if (!count) {
        if (!offset && allowEnd) return false;
        throw new Error('导出中间文件不完整');
      }
      offset += count;
      position += count;
    }
    return true;
  }
  const size = Buffer.alloc(4);
  while (fill(size, true)) {
    const chunk = Buffer.allocUnsafe(size.readUInt32LE());
    fill(chunk);
    yield* deserialize(chunk) as ExportCell[][];
  }
}
