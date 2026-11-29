import type { FileResource } from '@hongyan/contracts';

export async function fileHash(file: File) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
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
