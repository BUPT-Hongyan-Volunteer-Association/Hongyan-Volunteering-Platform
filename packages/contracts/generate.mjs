import { access, readFile, writeFile } from 'node:fs/promises';
import { createClient, toCase } from '@hey-api/openapi-ts';
import { parse } from 'yaml';

const spec = parse(await readFile('openapi.yaml', 'utf8'));
const output = 'src/generated';

// 从实际请求取 body 类型，保留生成器对只读、只写字段的区分。
const bodies = new Map();
const { schemas, parameters } = spec.components;
const sources = { ...schemas };
const query = {}, routes = {}, bodyLimits = [];
const apiPath = spec.servers[0].url;
if (!/^\/(?!\/)/.test(apiPath)) throw new Error('接口必须使用同源相对路径');
for (const [route, path] of Object.entries(spec.paths)) {
  for (const [method, operation] of Object.entries(path)) {
    const url = apiPath + route;
    routes[operation.operationId] = url;
    if (operation['x-json-limit']) {
      const pattern = url.split('{id}').map(RegExp.escape).join('[a-f0-9-]+');
      bodyLimits.push({ method: method.toUpperCase(), pattern, limit: operation['x-json-limit'] });
    }
    for (const param of operation.parameters ?? []) {
      if (param.in === 'query') (query[operation.operationId] ??= {})[param.name] = param;
    }
    const content = operation.requestBody?.content;
    const upload = content?.['multipart/form-data']?.schema;
    if (upload) sources[operation.operationId] = upload;
    const ref = content?.['application/json']?.schema?.$ref;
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
  'export const defaultJsonBytes = ' + spec['x-default-json-bytes'] + ';',
  'export const bodyLimits = ' + JSON.stringify(bodyLimits) + ' as const;',
  'export const components: object = ' + JSON.stringify(spec.components) + ';',
  '',
];

await createClient({ input: spec, output });
await writeFile(output + '/validation.gen.ts', server.join('\n'));

// 只把表单用得上的字段约束发到浏览器，完整的 JSON Schema 留在服务端。
function bounds(keyword) {
  const groups = {};
  for (const [name, schema] of Object.entries(sources)) {
    for (const [key, field] of Object.entries(schema.properties ?? {})) {
      if (field[keyword] !== undefined) (groups[name] ??= {})[key] = field[keyword];
    }
  }
  return groups;
}

const timeline = spec['x-timeline-interaction'];
if (timeline.colors.length !== schemas.timeline_activity.properties.color_index.maximum + 1)
  throw new Error('日程色表应与 color_index 的取值范围一致');
const answers = query.list_activity_registrations.answer_filters;
const hours = spec['x-template'];
const students = spec['x-student-template'];
for (const template of [hours, students]) await access('templates/' + template.filename);
const fields = {
  apiPath, sessionCookie: spec.components.securitySchemes.session_cookie.name,
  authPaths: { csrf: routes.get_csrf, login: routes.login, change: routes.change_password, profile: routes.get_profile },
  maxLength: bounds('maxLength'), maxItems: bounds('maxItems'), maximum: bounds('maximum'),
  pageSize: parameters.page_size.schema,
  searchLength: parameters.search.schema.maxLength,
  idempotency: parameters.idempotency.schema,
  participantLimit: query.list_activity_participants.student_ids['x-max-items'],
  answerFilters: { maxLength: answers.schema.maxLength, maxItems: answers['x-max-items'] },
  timelineColors: timeline.colors, windowDays: timeline.max_window_days,
  maxFileBytes: spec['x-max-upload-bytes'], maxImportRows: hours.capacity.max_data_rows,
  hourSheet: hours.worksheet, hourColumns: hours.columns, legacyColumns: hours.legacy_columns,
  hourIndex: Object.fromEntries(hours.field_mapping.map((key, i) => [key, i])),
  studentSheet: students.worksheet, optionalStudentColumns: students.optional_columns,
  identifierInputLimit: students.identifier_input_limit,
  studentLabels: Object.fromEntries(students.field_mapping.map((key, i) => [key, students.columns[i]])),
  campusDirectory: spec['x-campuses'],
};
const constants = Object.entries(fields).map(([key, value]) =>
  `export const ${key} = ${JSON.stringify(value)} as const;\n`);
constants.push(
  "export const fileLimit = maxFileBytes / 1024 / 1024 + ' MB';\n",
  `export const studentNumber = new RegExp(${JSON.stringify(schemas.student.properties.student_no.pattern)});\n`,
  `export const classNumber = new RegExp(${JSON.stringify(schemas.student_patch.properties.class_name.pattern)});\n`,
);
// 图片、下载和事件流直接交给浏览器，复用契约中的路径与参数。
for (const [name, path] of Object.entries({
  activityImage: routes.get_activity_group_image, evidenceFile: routes.download_evidence,
  rosterStream: routes.watch_activity_registrations,
})) {
  if (!path.includes('{id}')) throw new Error(name + ' 缺少路径参数 id');
  constants.push(`export const ${name} = (id: string) => ${JSON.stringify(path)}.replace('{id}', encodeURIComponent(id));\n`);
}
await writeFile(output + '/fields.gen.ts', constants.join(''));

// 模板使用静态资源导入，两个前端只打包自己使用的工作簿。
for (const [kind, { filename }] of Object.entries({ hour: hours, student: students })) {
  await writeFile(output + '/' + kind + 'Template.gen.ts',
    `import href from ${JSON.stringify('../../templates/' + filename + '?url')};
export default { href, download: ${JSON.stringify(filename)} };
`);
}
