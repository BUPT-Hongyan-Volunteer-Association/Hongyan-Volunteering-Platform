import { maxFileBytes, maxImportRows, templateFiles } from '@hongyan/contracts/fields';
import { ApiError, type FileResource } from '@hongyan/contracts';

export function workbookTemplate(kind: keyof typeof templateFiles) {
  const download = templateFiles[kind];
  return { download, href: new URL(`../../contracts/templates/${download}`, import.meta.url).href };
}

export const fileLimit = maxFileBytes / 1024 / 1024 + ' MB';
export const workbookHint = '.xlsx，最多 ' + fileLimit + '、' + maxImportRows.toLocaleString('en-US') + ' 条非空记录';
export function workbookError(file: File, label = '工作簿') {
  return /\.xlsx$/i.test(file.name) && file.size <= maxFileBytes
    ? '' : '请选择不超过 ' + fileLimit + ' 的 .xlsx ' + label;
}

export const canRetryUpload = (error: unknown) =>
  !(error instanceof ApiError) || !error.status || error.status >= 500 || error.status === 429;

// 用内容和文件名标识文件，首次提交和网络中断后的重试走同一条幂等路径。
export async function uploadSignature<T extends { file: File }>(body: T) {
  const { file } = body;
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  const hash = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return { ...body, file: [file.name, hash] };
}

export function downloadFilename(headers: Headers, fallback: string) {
  const header = headers.get('Content-Disposition');
  const encoded = header?.match(/(?:^|;)\s*filename\*=UTF-8''([^;]+)/i)?.[1]?.trim();
  if (encoded) {
    try { return decodeURIComponent(encoded); } catch { /* 继续读取普通文件名。 */ }
  }
  const plain = header?.match(/(?:^|;)\s*filename=(?:"([^"]*)"|([^;]+))/i);
  return (plain?.[1] ?? plain?.[2])?.trim() || fallback;
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function evidenceOptions(ids: string[] | undefined, files: FileResource[] | undefined, label: string) {
  const names = new Map(files?.map(file => [file.id, file.name]));
  return (ids ?? []).map((id, index) => ({ value: id, label: names.get(id) ?? label + ' ' + (index + 1) }));
}
