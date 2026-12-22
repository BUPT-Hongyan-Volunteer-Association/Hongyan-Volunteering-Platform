import { components, type RequestBodies } from '@hongyan/contracts/validation';
import { Ajv } from 'ajv';
import formats from 'ajv-formats';
import { BusinessError } from './http.js';

const ajv = new Ajv({ strict: false, allErrors: true });
formats.default(ajv);
ajv.addSchema({ $id: 'hongyan', components });

export function issues(name: keyof RequestBodies | 'activity_publication_content', body: unknown) {
  const check = ajv.getSchema('hongyan#/components/schemas/' + name)!;
  if (!check(body)) {
    return (check.errors ?? []).map((e) => ({
      field: [
        ...e.instancePath.split('/').filter(Boolean),
        e.params.missingProperty ?? e.params.additionalProperty,
      ]
        .filter(Boolean)
        .join('.'),
      code: 'validation_error',
      message: e.keyword === 'required' ? '缺少必填项' : '字段值或组合不符合要求',
    }));
  }
  return [];
}

export function validate<K extends keyof RequestBodies>(name: K, body: unknown): RequestBodies[K] {
  const problems = issues(name, body);
  if (problems.length) throw new BusinessError(422, 'validation_error', '请检查输入字段', problems);
  return body as RequestBodies[K];
}
