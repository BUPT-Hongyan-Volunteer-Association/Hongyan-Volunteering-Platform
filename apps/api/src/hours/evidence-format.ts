import { fileLimit, maxFileBytes } from '@hongyan/contracts/fields';
import { extname } from 'node:path';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObject, PDFStream } from 'pdf-lib';
import { BusinessError, invalid } from '../http.js';
import { checkEvidenceWorkbook } from '../ooxml.js';
import { mime } from './batch-data.js';

const types = new Map([['.pdf', 'application/pdf'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.xlsx', mime]]);
const activePdfNames = new Set(['JavaScript', 'JS', 'AA', 'Launch', 'EmbeddedFile', 'EmbeddedFiles', 'EF', 'RichMedia',
  'XFA', 'Rendition', 'Movie', 'Sound', '3D', 'GoToE', 'GoToR', 'SubmitForm', 'ImportData', 'URI', 'GoTo3DView',
  'ResetForm', 'Hide', 'SetOCGState', 'Named', 'GoToDp', 'GoToEmbedded', 'RichMediaExecute']);

const rejectActivePdf = () => invalid('file', '不能上传含主动内容的 PDF');
const pdfName = (name: PDFName) => name.decodeText().replace(/#([0-9a-f]{2})/gi,
  (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

async function checkPdf(buffer: Buffer) {
  if (!/^%PDF-(?:1\.\d|2\.0)/.test(buffer.toString('latin1', 0, 9)) || !/%%EOF\s*$/.test(buffer.subarray(-128).toString('latin1')))
    invalid('file', 'PDF 文件格式无效');
  const doc = await PDFDocument.load(buffer, { throwOnInvalidObject: true, updateMetadata: false });
  if (!doc.getPageCount()) invalid('file', 'PDF 缺少页面');
  // 解析压缩对象和间接对象。页面绘制流内的文本不参与动作名称判断。
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const pending: PDFObject[] = [obj];
    while (pending.length) {
      const item = pending.pop();
      if (item instanceof PDFStream) pending.push(item.dict);
      else if (item instanceof PDFDict) for (const [key, value] of item.entries()) {
        // PDF 可用目的地数组指定打开时显示的页面，其他打开动作会执行指令。
        if (pdfName(key) === 'OpenAction' && !(doc.context.lookup(value) instanceof PDFArray)) rejectActivePdf();
        pending.push(key, value);
      }
      else if (item instanceof PDFArray) for (const value of item.asArray()) pending.push(value);
      else if (item instanceof PDFName && activePdfNames.has(pdfName(item))) rejectActivePdf();
    }
  }
}

export async function evidenceContentType(name: string, buffer: Buffer, declared: string) {
  const type = types.get(extname(name).toLowerCase());
  if (!type || buffer.length === 0 || buffer.length > maxFileBytes) invalid('file', '请选择不超过 ' + fileLimit + ' 的 PDF、PNG、JPG 或 XLSX 文件');
  if (declared && declared !== 'application/octet-stream' && declared !== type) invalid('file', '文件类型与扩展名不符');
  try {
    if (type === 'application/pdf') await checkPdf(buffer);
    else if (type === mime) await checkEvidenceWorkbook(buffer);
    else if (type === 'image/png') {
      if (buffer.length < 45 || !buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          || buffer.toString('latin1', 12, 16) !== 'IHDR'
          || buffer.subarray(-8, -4).toString('latin1') !== 'IEND') invalid('file', 'PNG 格式无效');
      if (buffer.readUInt32BE(16) * buffer.readUInt32BE(20) > 32_000_000) invalid('file', '图片像素过多');
      PNG.sync.read(buffer, { checkCRC: true });
    } else {
      if (buffer.length < 4 || buffer.readUInt16BE(0) !== 0xffd8 || buffer.readUInt16BE(buffer.length - 2) !== 0xffd9)
        invalid('file', 'JPG 格式无效');
      jpeg.decode(buffer, { tolerantDecoding: false, maxResolutionInMP: 32, maxMemoryUsageInMB: 256 });
    }
  } catch (error) {
    if (error instanceof BusinessError) throw error;
    return invalid('file', '文件已损坏、受密码保护或与扩展名不符');
  }
  return type;
}
