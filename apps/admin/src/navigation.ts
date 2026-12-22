const reviews = () => import('./activities/ReviewPage.vue');
export const navigation = {
  inbox: { to: '/', label: '待办', icon: 'List', component: reviews, profile: true },
  schedule: { to: '/schedule', label: '全院日程', icon: 'Calendar',
    component: () => import('@hongyan/ui/SchedulePage.vue'), props: { scope: 'all' } },
  reviews: { to: '/reviews', label: '活动审核', icon: 'DocumentChecked', count: 'activity_reviews', query: { status: 'pending' },
    component: reviews, suffix: '/:id?', profile: true },
  hours: { to: '/hours', label: '时长审核', icon: 'Clock', count: 'hour_batches', query: { status: 'pending_review' },
    component: () => import('./hours/HourReview.vue'), suffix: '/:id?', profile: true },
  corrections: { to: '/manage/corrections', label: '错账修复', icon: 'CopyDocument', count: 'correction_groups', query: { group_status: 'pending_review' },
    component: () => import('@hongyan/ui/HourCorrectionGroups.vue'), suffix: '/:item?', detailQuery: 'new', props: { admin: true }, profile: true },
  incidents: { to: '/manage/incidents', label: '异常审核', icon: 'Warning', count: 'incidents', query: { status: 'pending' },
    component: () => import('@hongyan/ui/HourIncidents.vue'), detailQuery: 'incident_id', props: { mode: 'admin' } },
  appeals: { to: '/manage/appeals', label: '申诉与更正', icon: 'ChatLineSquare', count: 'appeals', query: { appeal_status: 'pending' },
    component: () => import('@hongyan/ui/HourAppeals.vue'), suffix: '/:item?', props: { mode: 'admin' } },
  students: { to: '/manage/students', label: '学生档案', icon: 'User', component: () => import('./management/StudentsPage.vue') },
  accounts: { to: '/manage/accounts', label: '账号与角色', icon: 'Key',
    component: () => import('./management/AccountLookup.vue'), suffix: '/:item?', profile: true },
  teams: { to: '/manage/teams', label: '活动团队', icon: 'User', component: () => import('./activities/TeamsPage.vue') },
  failures: { to: '/manage/failures', label: '通知失败队列', icon: 'Message',
    component: () => import('./management/NotificationFailures.vue'), suffix: '/:item?' },
  audit: { to: '/manage/audit', label: '审计记录', icon: 'Notebook', component: () => import('./management/AuditPage.vue') },
} as const;

export const queues = Object.values(navigation).filter(item => 'count' in item);
export const groups = [
  { label: '工作概览', items: [navigation.inbox, navigation.schedule] },
  { label: '审核办理', items: queues },
  { label: '人员与组织', items: [navigation.students, navigation.accounts, navigation.teams] },
  { label: '运行记录', items: [navigation.failures, navigation.audit] },
];
