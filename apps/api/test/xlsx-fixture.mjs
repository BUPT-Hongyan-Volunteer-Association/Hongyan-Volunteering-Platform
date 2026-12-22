// 测试用最小 XLSX 生成器：按模板的命名空间前缀、表格范围与共享文本形态生成工作簿。
import { zipSync, strToU8 } from 'fflate';

const escape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

export const importHeaders = ['学号', '姓名', '年级', '班级', '学院'];

const xml = '<?xml version="1.0" encoding="utf-8"?>';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = items => xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  items.join('') + '</Relationships>';
const relation = (id, type, target) =>
  `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"/>`;

export function buildWorkbook({ sheets, prefix = true, sharedStrings = false, compress = true }) {
  const p = prefix ? 'x:' : '';
  const ns = prefix ? `xmlns:x="${main}"` : `xmlns="${main}"`;
  const shared = new Map();
  const value = text => `<${p}v>${escape(text)}</${p}v>`;

  function cell(ref, spec) {
    if (spec == null) return '';
    const open = `<${p}c r="${ref}"`;
    const close = `</${p}c>`;
    const typed = (type, text) => `${open} t="${type}">${value(text)}${close}`;
    if (typeof spec === 'string') {
      if (!sharedStrings) return typed('str', spec);
      if (!shared.has(spec)) shared.set(spec, shared.size);
      return typed('s', shared.get(spec));
    }
    if (spec.blank) return open + '/>';
    if (spec.n !== undefined) return open + '>' + value(spec.n) + close;
    if (spec.f !== undefined) {
      const formula = `<${p}f>${escape(spec.f)}</${p}f>`;
      return open + '>' + formula + (spec.v === undefined ? '' : value(spec.v)) + close;
    }
    if (spec.inline !== undefined)
      return `${open} t="inlineStr"><${p}is><${p}t>${escape(spec.inline)}</${p}t></${p}is>${close}`;
    if (spec.bool !== undefined) return typed('b', spec.bool ? 1 : 0);
    if (spec.error !== undefined) return typed('e', spec.error);
    throw new Error('不支持的测试单元格：' + JSON.stringify(spec));
  }

  function sheetXml(sheet) {
    if (sheet.xml !== undefined) return sheet.xml;
    const rows = sheet.rows.map(({ number, cells }) => {
      const content = Object.entries(cells).sort(([a], [b]) => a.localeCompare(b))
        .map(([column, spec]) => cell(column + number, spec)).join('');
      return `<${p}row r="${number}">${content}</${p}row>`;
    });
    const dimension = sheet.dimension ? `<${p}dimension ref="${sheet.dimension}"/>` : '';
    const table = sheet.tableRef ? `<${p}tableParts count="1"><${p}tablePart r:id="rId1"/></${p}tableParts>` : '';
    const rel = prefix ? ` xmlns:r="${office}"` : '';
    return xml + `<${p}worksheet ${ns}${rel}>${dimension}<${p}sheetData>${rows.join('')}</${p}sheetData>${table}</${p}worksheet>`;
  }

  function tableXml({ tableRef, tableName = 'StudentRosterInput' }) {
    const columns = importHeaders.map((header, i) => `<${p}tableColumn id="${i + 1}" name="${header}"/>`);
    return xml + `<${p}table ${ns} id="1" name="${tableName}" displayName="${tableName}" ref="${tableRef}" headerRowCount="1" totalsRowCount="0">` +
      `<${p}tableColumns count="${columns.length}">${columns.join('')}</${p}tableColumns></${p}table>`;
  }

  const entries = {};
  const put = (path, content) => { entries[path] = strToU8(content); };
  put('[Content_Types].xml', xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>');
  put('_rels/.rels', relationships([relation('rId1', 'officeDocument', 'xl/workbook.xml')]));
  const names = sheets.map(({ name = '学生建档' }, i) =>
    `<${p}sheet name="${escape(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`);
  put('xl/workbook.xml', xml + `<${p}workbook ${ns} xmlns:r="${office}"><${p}sheets>${names.join('')}</${p}sheets></${p}workbook>`);
  const links = sheets.map((_, i) => relation('rId' + (i + 1), 'worksheet', `worksheets/sheet${i + 1}.xml`));
  if (sharedStrings) links.push(relation('shared', 'sharedStrings', 'sharedStrings.xml'));
  put('xl/_rels/workbook.xml.rels', relationships(links));

  for (const [i, sheet] of sheets.entries()) {
    const number = i + 1;
    put(`xl/worksheets/sheet${number}.xml`, sheetXml(sheet));
    if (sheet.tableRef) {
      const table = `tables/table${number}.xml`;
      put(`xl/worksheets/_rels/sheet${number}.xml.rels`, relationships([relation('rId1', 'table', '../' + table)]));
      put('xl/' + table, tableXml(sheet));
    }
  }
  if (sharedStrings) {
    const strings = Array.from(shared.keys(), text => `<${p}si><${p}t>${escape(text)}</${p}t></${p}si>`);
    put('xl/sharedStrings.xml', xml + `<${p}sst ${ns} count="${shared.size}" uniqueCount="${shared.size}">${strings.join('')}</${p}sst>`);
  }
  return Buffer.from(zipSync(entries, { level: compress ? 6 : 0 }));
}

export function rosterSheet(rows, options = {}) {
  const headers = options.columnOrder ?? (options.includeCollege === false ? importHeaders.slice(0, 4) : importHeaders);
  const valueIndex = new Map(importHeaders.map((label, index) => [label, index]));
  const header = {
    number: 1,
    cells: Object.fromEntries(headers.map((headerText, index) => [String.fromCharCode(65 + index), headerText])),
  };
  return {
    name: options.name ?? '学生建档',
    dimension: options.dimension,
    tableRef: options.tableRef,
    rows: [
      header,
      ...rows.map((row) => ({
        number: row.number,
        cells: {
          ...Object.fromEntries(
            headers.flatMap((header, index) => {
              const value = row.values[valueIndex.get(header)];
              return value === undefined || value === null
                ? []
                : [[String.fromCharCode(65 + index), value]];
            }),
          ),
          ...row.extra,
        },
      })),
    ],
  };
}
