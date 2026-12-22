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
