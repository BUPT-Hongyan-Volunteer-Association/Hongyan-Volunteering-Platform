import { activeRegistrationStatuses } from '@hongyan/contracts/activity';
import type { Receipt } from '@hongyan/contracts/types';
import type { Notice, Prisma } from '../generated/prisma/client.js';
import { invalid } from '../http.js';

export type ReceiptStatus = Receipt['status'];
const byStatus = {
  unread: { read_at: null },
  read: { read_at: { not: null }, acknowledged_at: null },
  acknowledged: { acknowledged_at: { not: null } },
} satisfies Record<ReceiptStatus, Prisma.NoticeReceiptWhereInput>;
const awaitingConfirmation = { acknowledged_at: null, follow_up_closed: false };

export const acceptedRegistration = { status: 'accepted' };
export const activeRegistration = { status: { in: activeRegistrationStatuses } };
const registrationByKind = new Map<string, Prisma.RegistrationWhereInput>([
  ['gathering', acceptedRegistration], ['change', activeRegistration],
]);
export const currentGatheringSource = { notice_kind: 'gathering', source_notice_id: null, is_current: true };

export function receiptStatus(value?: string) {
  if (value !== undefined && !Object.hasOwn(byStatus, value)) invalid('status', '回执状态无效');
  return value as ReceiptStatus | undefined;
}

export function acceptsConfirmation(notice: Pick<Notice, 'is_current' | 'requires_ack'>) {
  return notice.is_current && notice.requires_ack;
}

export function studentFollowUp(student_id: string): Prisma.NoticeReceiptWhereInput {
  return {
    ...awaitingConfirmation,
    notice: { is_current: true, requires_ack: true, OR: [
      { notice_kind: { notIn: [...registrationByKind.keys()] } },
      ...Array.from(registrationByKind, ([notice_kind, registration]) => ({
        notice_kind, activity: { registrations: { some: { student_id, ...registration } } },
      })),
    ] },
  };
}

/** 本版首发与仍有效的独立补发；已确认者也属于已送达范围。 */
export function gatheringReceipts(activity_id: string, source_notice_id: string): Prisma.NoticeReceiptWhereInput {
  return { OR: [{ notice_id: source_notice_id }, { notice: { activity_id, source_notice_id, is_current: true } }] };
}

/** 历史快照只查指定通知。当前集合源的待跟进名单包含有效补发。 */
export function receiptWhere(
  notice: Pick<Notice, 'id' | 'activity_id' | 'notice_kind' | 'is_current' | 'requires_ack'>,
  { status, follow_up_only }: { status?: ReceiptStatus; follow_up_only: boolean },
): Prisma.NoticeReceiptWhereInput | null {
  const filter = status && byStatus[status];
  if (!follow_up_only) return { notice_id: notice.id, ...filter };
  if (!acceptsConfirmation(notice) || status === 'acknowledged') return null;
  const registration = registrationByKind.get(notice.notice_kind);
  return {
    ...(notice.notice_kind === 'gathering' ? gatheringReceipts(notice.activity_id, notice.id) : { notice_id: notice.id }),
    ...awaitingConfirmation, ...filter,
    ...(registration && { student: { registrations: { some: { activity_id: notice.activity_id, ...registration } } } }),
  };
}
