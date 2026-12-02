import { computed, shallowRef } from 'vue';
import { type ApiError, type HourBatch, type HourRow } from '@hongyan/contracts';
import { localDateTime } from './activityDisplay';
export { message, noAccess } from './usePageRead';

export const statuses: Record<HourBatch['status'], string> = {
  validating: '校验中', invalid: '内容有误', ready: '校验完成', failed: '系统校验失败',
  pending_review: '待审核', approved: '已批准', rejected: '已驳回',
};
export const actions: Record<HourRow['action'], string> = {
  add: '新增', skip_identical: '重复跳过', correct: '更正', void: '撤销', review_only: '仅更新违纪信息', error: '错误',
};
export const modes: Record<HourBatch['mode'], string> = { new: '新增', correction: '更正', void: '撤销' };
export const misconductLabels = { reported: '有', none: '无', not_provided: '未提供' };
export const fields: Record<string,string> = { student_no:'学号', student_name:'姓名', activity_code:'活动编号',
  service_date:'服务日期', credited_hours:'认证时长', remark:'备注', misconduct_reported:'是否有违纪情况', file:'工作簿' };
export const signed = (value?: string) => value === undefined ? '—' : Number(value) > 0 ? '+' + value : value;
export function beijing(value?: string) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? localDateTime(date) : date.toString();
}

type ReviewWarnings = Pick<HourBatch, 'warnings' | 'warning_snapshot_hash'>;

export function useReviewWarnings(current: () => ReviewWarnings | undefined) {
  const revised = shallowRef<ReviewWarnings>();
  const snapshot = computed(() => revised.value ?? current());
  return {
    warnings: computed(() => snapshot.value?.warnings ?? []),
    hash: computed(() => snapshot.value?.warning_snapshot_hash),
    reset() { revised.value = undefined; },
    refreshFrom(error: ApiError) {
      const context = error.body?.context;
      if (error.body?.code !== 'warning_review_required' ||
        !context?.warnings || !context.warning_snapshot_hash) return false;
      revised.value = { warnings: context.warnings, warning_snapshot_hash: context.warning_snapshot_hash };
      return true;
    },
  };
}

export const incidentKinds = { late: '迟到', absent: '缺席', unregistered_participation: '未报名参加', other: '其他' } as const;
