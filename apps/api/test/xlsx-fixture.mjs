// 测试用最小 XLSX 生成器：按模板的命名空间前缀、表格范围与共享文本形态生成工作簿。
import { zipSync, strToU8 } from 'fflate';

export const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const escape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const importHeaders = ['学号', '姓名', '年级', '班级', '学院'];

const xml = '<?xml version="1.0" encoding="utf-8"?>';
const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = items => xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  items.join('') + '</Relationships>';
const relation = (id, type, target) =>
  `<Relationship Id="${id}" Type="${office}/${type}" Target="${target}"/>`;

const ns = `xmlns:x="${main}"`;

export function buildWorkbook(sheet) {
  const { name = '学生建档', sharedStrings = false, tableRef } = sheet;
  const shared = new Map();
  const value = text => `<x:v>${escape(text)}</x:v>`;

  function cell(ref, spec) {
    if (spec == null) return '';
    const open = `<x:c r="${ref}"`;
    const close = `</x:c>`;
    const typed = (type, text) => `${open} t="${type}">${value(text)}${close}`;
    if (typeof spec === 'string') {
      if (!sharedStrings) return typed('str', spec);
      if (!shared.has(spec)) shared.set(spec, shared.size);
      return typed('s', shared.get(spec));
    }
    if (spec.blank) return open + '/>';
    if (spec.n !== undefined) return open + '>' + value(spec.n) + close;
    if (spec.f !== undefined) {
      const formula = `<x:f>${escape(spec.f)}</x:f>`;
      return open + '>' + formula + (spec.v === undefined ? '' : value(spec.v)) + close;
    }
    if (spec.inline !== undefined)
      return `${open} t="inlineStr"><x:is><x:t>${escape(spec.inline)}</x:t></x:is>${close}`;
    throw new Error('不支持的测试单元格：' + JSON.stringify(spec));
  }

  function sheetXml() {
    if (sheet.xml !== undefined) return sheet.xml;
    const rows = sheet.rows.map(({ number, cells }) => {
      const content = Object.entries(cells).sort(([a], [b]) => a.localeCompare(b))
        .map(([column, spec]) => cell(column + number, spec)).join('');
      return `<x:row r="${number}">${content}</x:row>`;
    });
    const dimension = sheet.dimension ? `<x:dimension ref="${sheet.dimension}"/>` : '';
    const table = tableRef ? `<x:tableParts count="1"><x:tablePart r:id="rId1"/></x:tableParts>` : '';
    return xml + `<x:worksheet ${ns} xmlns:r="${office}">${dimension}<x:sheetData>${rows.join('')}</x:sheetData>${table}</x:worksheet>`;
  }

  function tableXml() {
    const tableName = 'StudentRosterInput';
    const columns = importHeaders.map((header, i) => `<x:tableColumn id="${i + 1}" name="${header}"/>`);
    return xml + `<x:table ${ns} id="1" name="${tableName}" displayName="${tableName}" ref="${tableRef}" headerRowCount="1" totalsRowCount="0">` +
      `<x:tableColumns count="${columns.length}">${columns.join('')}</x:tableColumns></x:table>`;
  }

  const entries = {};
  const put = (path, content) => { entries[path] = strToU8(content); };
  put('[Content_Types].xml', xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>');
  put('_rels/.rels', relationships([relation('rId1', 'officeDocument', 'xl/workbook.xml')]));
  const sheetTag = `<x:sheet name="${escape(name)}" sheetId="1" r:id="rId1"/>`;
  put('xl/workbook.xml', xml + `<x:workbook ${ns} xmlns:r="${office}"><x:sheets>${sheetTag}</x:sheets></x:workbook>`);
  const links = [relation('rId1', 'worksheet', 'worksheets/sheet1.xml')];
  if (sharedStrings) links.push(relation('shared', 'sharedStrings', 'sharedStrings.xml'));
  put('xl/_rels/workbook.xml.rels', relationships(links));
  put('xl/worksheets/sheet1.xml', sheetXml());
  if (tableRef) {
    put('xl/worksheets/_rels/sheet1.xml.rels', relationships([relation('rId1', 'table', '../tables/table1.xml')]));
    put('xl/tables/table1.xml', tableXml());
  }
  if (sharedStrings) {
    const strings = Array.from(shared.keys(), text => `<x:si><x:t>${escape(text)}</x:t></x:si>`);
    put('xl/sharedStrings.xml', xml + `<x:sst ${ns} count="${shared.size}" uniqueCount="${shared.size}">${strings.join('')}</x:sst>`);
  }
  return Buffer.from(zipSync(entries));
}

export function rosterWorkbook(rows, options = {}) {
  const headers = options.columnOrder ?? (options.includeCollege === false ? importHeaders.slice(0, 4) : importHeaders);
  const valueIndex = new Map(importHeaders.map((label, index) => [label, index]));
  const header = {
    number: 1,
    cells: Object.fromEntries(headers.map((headerText, index) => [String.fromCharCode(65 + index), headerText])),
  };
  return buildWorkbook({
    name: options.name,
    sharedStrings: options.sharedStrings ?? true,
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
  });
}
