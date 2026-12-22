import type { Registration } from '@hongyan/contracts';
import { registrationLabels } from '@hongyan/contracts/activity';
import { localDateTime } from '@hongyan/ui/activityDisplay';

export const requestKinds = { exit: '退出申请', restoration: '恢复申请' } as const;
export type RequestKind = keyof typeof requestKinds;
export const requestStates = {
  pending: '待处理', approved: '已批准', rejected: '已驳回', withdrawn: '已撤回', cancelled: '已取消',
} as const;

export function registrationSummary(row: Registration) {
  return {
    id: row.id,
    title: row.activity_title || row.item_label || '整项活动',
    status: registrationLabels[row.status],
    date: row.submitted_at,
    dateLabel: localDateTime(row.submitted_at),
    summary: [
      row.activity_status === 'cancelled' && '活动已取消',
      row.activity_status === 'completed' && '活动已结束',
      row.activity_status === 'archived' && '活动已归档',
      row.pending_exit_request_id && '退出申请待处理',
      row.pending_restoration_request_id && '恢复申请待处理',
      row.activity_title && row.item_label,
      (row.reapplication_status === 'limit_reached' || row.status === 'withdrawn' && row.reapplication_used) && '重新报名机会已用完',
      row.reapplication_status === 'closed' && '当前未开放报名，无法重新报名',
      row.reapplication_status === 'item_unavailable' && '原报名项已调整，可到活动详情查看当前开放的报名项',
      row.decision_reason && '处理说明 · ' + row.decision_reason,
    ].filter(Boolean).join('　'),
    registration: row,
  };
}
