import type { FileResource } from '@hongyan/contracts/types';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../database.js';
import { invalid } from '../http.js';

export const evidenceMetadata = { id: true, name: true, content_type: true, purpose: true, size: true, created_at: true } as const;
export const withEvidenceFiles = { evidence_files: { select: evidenceMetadata, orderBy: { created_at: 'asc' } } } as const;
type Metadata = Prisma.EvidenceFileGetPayload<{ select: typeof evidenceMetadata }>;
export function evidenceFileView(row: Metadata): FileResource {
  return { ...row, created_at: row.created_at.toISOString() };
}

const bindingFields = { hours_evidence: 'batch_id', incident_evidence: 'incident_id', appeal_evidence: 'appeal_id' } as const;
export async function bindEvidence(tx: Tx, ids: string[] | undefined, scope: {
  purpose: keyof typeof bindingFields; accountId: string; activityId: string; businessId: string; targetId?: string;
}): Promise<Metadata[]> {
  if (!ids?.length) return [];
  const files = await tx.evidenceFile.updateManyAndReturn({
    where: { id: { in: ids }, purpose: scope.purpose, uploaded_by: scope.accountId, activity_id: scope.activityId,
      target_id: scope.targetId ?? null, batch_id: null, appeal_id: null, incident_id: null },
    data: { [bindingFields[scope.purpose]]: scope.businessId }, select: evidenceMetadata,
  });
  if (files.length !== ids.length) invalid('evidence_file_ids', '附件的用途、归属或绑定状态不匹配');
  const byId = new Map(files.map(file => [file.id, file]));
  return ids.map(id => byId.get(id.toLowerCase())!);
}
