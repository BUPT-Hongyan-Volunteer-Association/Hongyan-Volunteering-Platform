import { json, type Tx } from './database.js';

const sensitiveKey = /password|token|secret|session|credential|contents|attachment|file_data/i;
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => {
      if (key === 'credential_pending' && typeof item === 'boolean') return [key, item];
      return [key, sensitiveKey.test(key) ? '[已脱敏]' : redact(item)];
    }));
  return value;
}

type AuditEntry = { actor_id: string; action: string; resource_type: string; resource_id: string;
  reason?: string; before?: unknown; after?: unknown };

function auditFields({ before, after, ...fields }: AuditEntry) {
  return { ...fields, ...(before !== undefined && { before: json(redact(before)) }),
    ...(after !== undefined && { after: json(redact(after)) }) };
}

export async function audit(tx: Tx, event: AuditEntry) {
  await tx.auditEvent.create({ data: auditFields(event) });
}

export async function auditMany(tx: Tx, events: AuditEntry[]) {
  await tx.auditEvent.createMany({ data: events.map(auditFields) });
}
