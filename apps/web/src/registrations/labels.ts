import type { Participation, Registration } from '@hongyan/contracts';
import { registrationLabels } from '@hongyan/contracts/activity';
import { statusLabels } from '@hongyan/ui/activityDisplay';

export const requestKinds = { exit: '退出申请', restoration: '恢复申请' } as const;
export type RequestKind = keyof typeof requestKinds;
export const requestStates = {
  pending: '待处理', approved: '已批准', rejected: '已驳回', withdrawn: '已撤回', cancelled: '已取消',
} as const;

function pendingRequest(row: Registration) {
  if (row.pending_exit_request_id) return '退出申请待处理';
  if (row.pending_restoration_request_id) return '恢复申请待处理';
}

export function nextStep(row: Participation, filter: string) {
  const { registrations, activity_status, pending_notice_count } = row;
  const reminder = pending_notice_count + ' 条通知待确认';
  if (activity_status !== 'published') return statusLabels[activity_status] + ' · ' + (pending_notice_count ? reminder : '查看记录');
  if (pending_notice_count) return reminder;
  for (const entry of registrations) {
    const request = pendingRequest(entry);
    if (request) return request;
  }
  if (!registrations.length) return row.appeal_count ? '查看反馈进度' : row.incident_count ? '核对活动记录' : '核对时长';
  const selected = registrations.find(r => r.status === filter);
  if (!selected && registrations.some(r => r.status !== registrations[0].status)) return '按报名项查看进度';
  return registrationStep(selected ?? registrations[0]);
}

export function registrationStep(row: Registration) {
  return pendingRequest(row) || {
    accepted: '核对服务安排', submitted: '等待审核结果', waitlisted: '等待补位通知',
    withdrawn: row.reapplication_used ? '查看报名记录' : '查看重报条件', rejected: '查看处理结果', exited: '查看退出记录',
  }[row.status];
}

export function decisionLabel(status: Registration['status'], activity: Participation['activity_status'], withStep = false) {
  if (withStep && activity === 'published' && status === 'submitted') return '已提交';
  if (activity !== 'published' && status === 'submitted') return '已提交，未处理';
  if (activity !== 'published' && status === 'waitlisted') return '原为候补';
  return registrationLabels[status];
}

export function registrationSummary(row: Registration, status = row.activity_status ?? 'published') {
  const active = status === 'published';
  return {
    id: row.id,
    title: row.activity_title || row.item_label || '整项活动',
    status: decisionLabel(row.status, status),
    date: row.submitted_at,
    datePrefix: '报名于',
    summary: [
      !active && row.activity_status && '活动' + statusLabels[row.activity_status],
      active && pendingRequest(row),
      row.activity_title && row.item_label,
      active && (row.reapplication_status === 'limit_reached' || row.status === 'withdrawn' && row.reapplication_used) && '重新报名机会已用完',
      active && row.reapplication_status === 'closed' && '当前未开放报名，无法重新报名',
      active && row.reapplication_status === 'item_unavailable' && '原报名项已调整，可到活动详情查看当前开放的报名项',
      row.decision_reason && '处理说明 · ' + row.decision_reason,
    ].filter(Boolean).join('　'),
    registration: row,
  };
}
