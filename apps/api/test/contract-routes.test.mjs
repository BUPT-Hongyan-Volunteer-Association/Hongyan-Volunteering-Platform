import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { createApp } from '../dist/app.js';
import { prepareTestDatabase } from './prepare-test-database.mjs';

test('契约中的每个请求都匹配到对应的方法和路由', async t => {
  const file = new URL('../../../packages/contracts/openapi_v1.2.5.yaml', import.meta.url);
  const contract = parse(readFileSync(file, 'utf8'));
  await prepareTestDatabase(t, { DEMO_STAFF_PASSWORD: randomUUID() });
  const app = await createApp();
  try {
    await app.init();
    const layers = app.getHttpAdapter().getInstance().router.stack.filter(layer => layer.route);
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
    for (const [path, operations] of Object.entries(contract.paths)) {
      const url = contract.servers[0].url + path;
      const sample = url.replace(/\{[^}]+\}/g, 'route-param');
      const expected = url.replace(/\{[^}]+\}/g, '{}');
      for (const method of methods.filter(key => Object.hasOwn(operations, key))) {
        const first = layers.find(layer => layer.route.methods[method] && layer.match(sample));
        // Express and OpenAPI can use different names for the same positional parameter.
        assert.equal(first?.route.path.replace(/:\w+/g, '{}'), expected, method.toUpperCase() + ' ' + url);
      }
    }
  } finally {
    await app.close();
  }
});
