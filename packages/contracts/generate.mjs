import { readFile, writeFile } from 'node:fs/promises';
import { createClient, toCase } from '@hey-api/openapi-ts';
import { parse } from 'yaml';

const spec = parse(await readFile('openapi_v1.2.5.yaml', 'utf8'));
const output = 'src/generated';

// 从实际请求取 body 类型，保留生成器对只读、只写字段的区分。
const bodies = new Map();
for (const path of Object.values(spec.paths)) {
  for (const operation of Object.values(path)) {
    const ref = operation.requestBody?.content?.['application/json']?.schema?.$ref;
    if (!ref) continue;
    const name = ref.split('/').at(-1);
    bodies.set(name, toCase(operation.operationId, 'PascalCase') + 'Data');
  }
}
const server = [
  "import type * as Api from './types.gen.js';",
  'export type RequestBodies = {',
  ...Array.from(bodies, ([name, type]) => `  ${name}: Api.${type}['body'];`),
  '};',
  'export const components: object = ' + JSON.stringify(spec.components) + ';',
  '',
];

await createClient({ input: spec, output });
await writeFile(output + '/validation.gen.ts', server.join('\n'));

// 客户端和工作线程只需要上传限制、工作表名与表头。
const hours = spec['x-template'];
const students = spec['x-student-template'];
const labels = Object.fromEntries(students.field_mapping.map((key, i) => [key, students.columns[i]]));
await writeFile(output + '/uploads.gen.ts', [
  `export const maxFileBytes = ${spec['x-max-upload-bytes']};`,
  `export const maxImportRows = ${hours.capacity.max_data_rows};`,
  `export const hourSheet = ${JSON.stringify(hours.worksheet)};`,
  `export const hourColumns = ${JSON.stringify(hours.columns)} as const;`,
  `export const studentSheet = ${JSON.stringify(students.worksheet)};`,
  `export const studentLabels = ${JSON.stringify(labels)} as const;`,
  '',
].join('\n'));
