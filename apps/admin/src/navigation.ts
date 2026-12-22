export const navigation = {
  inbox: { to: '/', label: '待办', icon: 'List' },
  schedule: { to: '/schedule', label: '全院日程', icon: 'Calendar' },
  teams: { to: '/manage/teams', label: '活动团队', icon: 'User' },
  reviews: { to: '/reviews', label: '活动审核', icon: 'DocumentChecked', count: 'activity_reviews', query: { status: 'pending' } },
  hours: { to: '/hours', label: '时长审核', icon: 'Clock', count: 'hour_batches', query: { status: 'pending_review' } },
  corrections: { to: '/manage/corrections', label: '错账修复', icon: 'CopyDocument', count: 'correction_groups', query: { group_status: 'pending_review' } },
  incidents: { to: '/manage/incidents', label: '异常审核', icon: 'Warning', count: 'incidents', query: { status: 'pending' } },
  appeals: { to: '/manage/appeals', label: '申诉与更正', icon: 'ChatLineSquare', count: 'appeals', query: { appeal_status: 'pending' } },
  students: { to: '/manage/students', label: '学生档案', icon: 'User' },
  accounts: { to: '/manage/accounts', label: '账号与角色', icon: 'Key' },
  failures: { to: '/manage/failures', label: '通知失败队列', icon: 'Message' },
  audit: { to: '/manage/audit', label: '审计记录', icon: 'Notebook' },
} as const;

const { reviews, hours, corrections, incidents, appeals } = navigation;
export const queues = [reviews, hours, corrections, incidents, appeals];

export const groups = [
  { label: '工作概览', items: [navigation.inbox, navigation.schedule] },
  { label: '审核办理', items: queues },
  { label: '人员与组织', items: [navigation.students, navigation.accounts, navigation.teams] },
  { label: '运行记录', items: [navigation.failures, navigation.audit] },
];
