import type { HourImportSummary } from '@hongyan/contracts/types';
import type { Tx } from '../database.js';
import { createHash } from 'node:crypto';
import { evidenceFileView } from './evidence.js';
import type { HourImportBatch } from '../generated/prisma/client.js';

export const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const emptySummary = () => ({ warnings: [], warning_snapshot_hash: digest('[]'), progress: 0 });
export interface SourceInfo {
  source_file_name?: string; source_hash?: string; batch_code: string; activity_title: string; activity_code: string;
  submitted_by_name?: string;
  schedule_revision?: number; previous_batch_id?: string; source_description?: string; evidence_file_ids?: string[];
}
export function batchView(batch: HourImportBatch & { evidence_files?: Parameters<typeof evidenceFileView>[0][] }) {
  return { ...(batch.metadata as unknown as SourceInfo), ...(batch.summary as object),
    ...(batch.evidence_files && { evidence_files: batch.evidence_files.map(evidenceFileView) }),
    id: batch.id, activity_id: batch.activity_id, ...(batch.source_file_id && { source_file_id: batch.source_file_id }), mode: batch.mode,
    status: batch.status, version: batch.version, retry_count: batch.retry_count, submitted_by: batch.submitted_by,
    ...(batch.submitted_at && { submitted_at: batch.submitted_at.toISOString() }),
    ...(batch.reviewed_at && { reviewed_at: batch.reviewed_at.toISOString() }),
    ...(batch.reviewed_by && { reviewed_by: batch.reviewed_by }),
    ...(batch.decision_reason && { decision_reason: batch.decision_reason }),
    created_at: batch.created_at.toISOString(), updated_at: batch.updated_at.toISOString() };
}

// The caller already selected the authorized page in the same snapshot. Keep the
// large warning array in PostgreSQL and preserve that page's original ordering.
export async function batchSummaries(tx: Tx, batchIds: string[]) {
  if (!batchIds.length) return [];
  type SummaryRow = Pick<HourImportSummary, 'id' | 'activity_id' | 'status' | 'mode'>
    & { created_at: Date; submitted_at: Date | null;
      labels: Pick<HourImportSummary, 'batch_code' | 'activity_title' | 'source_file_name' | 'submitted_by_name' | 'valid_count'> };
  const rows = await tx.$queryRaw<SummaryRow[]>`
    SELECT b.id, b.activity_id, b.status, b.mode, b.created_at, b.submitted_at,
           jsonb_strip_nulls(jsonb_build_object(
             'batch_code', b.metadata->'batch_code', 'activity_title', b.metadata->'activity_title',
             'source_file_name', b.metadata->'source_file_name', 'submitted_by_name', b.metadata->'submitted_by_name',
             'valid_count', b.summary->'valid_count'
           )) AS labels
    FROM unnest(${batchIds}::uuid[]) WITH ORDINALITY AS page(id, ordinal)
    JOIN hour_import_batch AS b ON b.id = page.id ORDER BY page.ordinal`;
  return rows.map(({ labels, created_at, submitted_at, ...fields }): HourImportSummary => ({
    ...fields, ...labels, created_at: created_at.toISOString(),
    ...(submitted_at && { submitted_at: submitted_at.toISOString() }),
  }));
}
