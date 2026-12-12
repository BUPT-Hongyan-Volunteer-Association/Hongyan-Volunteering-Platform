import { setImmediate } from 'node:timers/promises';

const maxKeys = 64;

// 只合并同一轮事件循环中已到达的读取。查库前摘下当前批次，后到请求不能复用旧快照。
export function collectReads<Scope, Result>(load: (scope: Scope, ids: string[]) => Promise<Result>) {
  const pending = new Map<Scope, { ids: Set<string>; result: Promise<Result> }>();
  return (scope: Scope, id: string) => {
    let batch = pending.get(scope);
    if (!batch) {
      const ids = new Set<string>();
      const result = setImmediate().then(() => {
        if (pending.get(scope)?.ids === ids) pending.delete(scope);
        return load(scope, [...ids]);
      });
      batch = { ids, result };
      pending.set(scope, batch);
    }
    batch.ids.add(id);
    if (batch.ids.size === maxKeys) pending.delete(scope);
    return batch.result;
  };
}
