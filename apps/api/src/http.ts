import { maxFileBytes, pageSize, searchLength } from '@hongyan/contracts/fields';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { HttpException, StreamableFile } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

export class BusinessError extends HttpException {
  constructor(
    status: number,
    code: string,
    message: string,
    details?: { field: string; row?: number; code: string; message: string }[],
    context?: object,
  ) {
    super({ code, message, ...(details && { details }), ...(context && { context }) }, status);
  }
}
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
export function invalid(field: string, message: string): never {
  throw new BusinessError(422, 'validation_error', message, [
    { field, code: 'validation_error', message },
  ]);
}

export function checkSearch(q: unknown) {
  if (q !== undefined && (typeof q !== 'string' || q.length > searchLength))
    invalid('q', '搜索词最多 ' + searchLength + ' 个字符');
}

export function pagination(query: Record<string, string>) {
  const page = Number(query.page ?? 1),
    page_size = Number(query.page_size ?? pageSize.default);
  if (!Number.isSafeInteger(page) || page < 1) invalid('page', '页码必须为正整数');
  if (!Number.isInteger(page_size) || page_size < pageSize.minimum || page_size > pageSize.maximum)
    invalid('page_size', '每页显示 ' + pageSize.minimum + ' 至 ' + pageSize.maximum + ' 条');
  return { page, page_size, skip: (page - 1) * page_size };
}

export function envelope<T>(data: T) {
  return { data, request_id: randomUUID() };
}
export function denied(): never {
  throw new BusinessError(403, 'forbidden', '当前身份无权执行此操作');
}
export function invisible(): never {
  throw new BusinessError(404, 'not_found', '记录不存在或不可见');
}
export function expired(): never {
  throw new BusinessError(401, 'unauthorized', '请重新登录');
}

export function checkVersion(actual: number, expected: number) {
  if (actual !== expected)
    throw new BusinessError(409, 'version_conflict', '版本已更新，请刷新后复核');
}
export function wrongState(): never {
  throw new BusinessError(409, 'invalid_state', '当前状态不允许此操作');
}

// multipart 的原始文件名可能已解码，也可能仍以 Latin-1 表示 UTF-8 字节。
// Multer 的 fileSize 包含上限本身。文件解析前仍由对应路由鉴权。
export function fileUpload(limits: { fields: number; fieldSize?: number }) {
  return FileInterceptor('file', { limits: { fileSize: maxFileBytes, files: 1, ...limits } });
}

export function uploadedFileName(originalName: string) {
  if (/[^\u0000-\u00ff]/.test(originalName)) return originalName;
  const decoded = Buffer.from(originalName, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? originalName : decoded;
}

export function attachment(res: Response, file: { buffer: Buffer; contentType: string; fileName: string }) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return new StreamableFile(file.buffer, { type: file.contentType, length: file.buffer.length,
    disposition: "attachment; filename*=UTF-8''" + encodeURIComponent(file.fileName).replace(/'/g, '%27') });
}
