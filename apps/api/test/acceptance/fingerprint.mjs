import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
export function businessFingerprint() {
  const directory = 'apps/api/dist';
  const inputs = readdirSync(join(root, directory), { recursive: true })
    .filter(path => path.endsWith('.js')).map(path => join(directory, path));
  inputs.push('packages/contracts/src/activity.ts', 'packages/contracts/openapi_v1.2.5.yaml');
  const hash = createHash('sha256');
  for (const path of inputs.sort()) {
    const digest = createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    hash.update(path.replaceAll('\\', '/') + '\0' + digest + '\n');
  }
  return hash.digest('hex');
}
