export const requestKinds = { exit: '退出申请', restoration: '恢复申请' } as const;
export type RequestKind = keyof typeof requestKinds;
export const requestStates = {
  pending: '待处理', approved: '已批准', rejected: '已驳回', withdrawn: '已撤回', cancelled: '已取消',
} as const;
