import { createRouter, createWebHistory, type LocationQuery, type RouteRecordSingleView } from 'vue-router';

const editor = () => import('./activities/ActivityEditor.vue');
const calendar = () => import('@hongyan/ui/SchedulePage.vue');

export const discovery = {
  path: '/', name: 'discovery', component: () => import('./activities/PublicActivities.vue'),
  meta: { title: '活动发现', icon: 'Search', profile: true },
} as const;
export const schedule = {
  path: '/schedule', name: 'schedule', component: calendar, props: { scope: 'public' },
  meta: { title: '活动日程', icon: 'Calendar', studentSchedule: true },
} as const;
export const notices = {
  path: '/notices/:item?', name: 'notices', component: () => import('./notices/MyNotices.vue'),
  meta: { title: '通知', icon: 'Bell', personal: true },
} as const;
const mine = {
  path: '/mine', name: 'mine', component: () => import('./PersonalPage.vue'),
  meta: { title: '我的', icon: 'User', personal: true, profile: true },
} as const;
export const studentNav = [
  discovery, schedule,
  { path: '/registrations/:item?', name: 'registrations', component: () => import('./registrations/MyRegistrations.vue'),
    meta: { title: '我的参与', icon: 'Tickets', personal: true } },
  notices, mine,
] as const;
export const publicNav = studentNav.filter(item => !('personal' in item.meta));

export const managed = {
  path: '/managed', name: 'managed', component: () => import('./activities/ManagedActivities.vue'),
  meta: { title: '我的管理活动', icon: 'FolderOpened', organizer: true, profile: true },
} as const;
export const managedSchedule = {
  path: '/managed-schedule', name: 'managed-schedule', component: calendar, props: { scope: 'managed' },
  meta: { title: '管理日程', icon: 'Clock', organizer: true },
} as const;
export const managedNav = [
  managed,
  { path: managed.path + '/new', name: 'new-activity', component: editor,
    meta: { title: '新建活动', icon: 'Plus', organizer: true } },
  managedSchedule,
] as const;

type Tab = Pick<RouteRecordSingleView, 'component' | 'props'> & { name: string; path: string; label: string };
function group(label: string, start: Tab, ...others: Tab[]) {
  return { label, start, links: [start, ...others] };
}
export const overview = { name: 'managed-overview', path: managed.path + '/:id', label: '团队与交接',
  component: () => import('./activities/ActivityWorkspace.vue') };
export const edit = { name: 'activity-edit', path: 'edit', label: '编辑与送审', component: editor };
export const activityNotices = { name: 'activity-notices', path: 'notices/:item?', label: '通知与回执', component: () => import('./notices/ActivityNotices.vue') };
export const incidents = { name: 'activity-incidents', path: 'incidents', label: '异常登记', component: () => import('./activities/ActivityIncidents.vue') };
const batches = { name: 'hour-batches', path: 'batches', label: '时长批次', component: () => import('./hours/HourBatches.vue') };
export const corrections = { name: 'activity-hour-corrections', path: 'corrections/:item?', label: '错账修复', component: () => import('@hongyan/ui/HourCorrectionGroups.vue') };
export const activityGroups = [
  group('活动设置', overview, edit),
  group('报名管理',
    { name: 'roster', path: 'roster', label: '报名名单', component: () => import('./registrations/Roster.vue') },
    { name: 'organizer-section', path: 'requests/:item?', label: '退出与恢复', component: () => import('./registrations/RequestWorkspace.vue'),
      props: route => ({ activityId: String(route.params.id), requestId: route.params.item || undefined }) }),
  group('通知与现场', activityNotices, incidents),
  group('时长管理', batches,
    { name: 'activity-hours', path: 'hours', label: '时长台账', component: () => import('./hours/ActivityHours.vue') },
    corrections,
    { name: 'activity-hour-appeals', path: 'appeals/:item?', label: '时长反馈', component: () => import('@hongyan/ui/HourAppeals.vue'), props: { mode: 'organizer' } }),
];

const personal = { section: mine.name, personal: mine.meta.personal };
export const router = createRouter({
  history: createWebHistory(),
  routes: [
    ...studentNav, ...managedNav,
    { path: '/activities/:id', component: discovery.component,
      meta: { ...discovery.meta, section: discovery.name, title: '活动详情', detail: true } },
    { path: mine.path + schedule.path, component: calendar, props: { scope: 'mine' },
      meta: { ...schedule.meta, section: schedule.name, personal: true } },
    { path: mine.path + '/settings', component: () => import('./AccountSettings.vue'),
      meta: { ...personal, title: '账号管理', profile: true } },
    { path: mine.path + '/hours/:item?', name: 'hours', component: () => import('./hours/MyHours.vue'),
      meta: { ...personal, title: '我的时长' } },
    { path: mine.path + '/feedback/:item?', name: 'feedback', component: () => import('./hours/MyFeedback.vue'),
      meta: { ...personal, title: '本人记录与反馈' } },
    {
      ...overview,
      meta: { ...managed.meta, section: managed.name, title: '活动工作区' },
      children: [
        ...activityGroups.flatMap(group => group.links).filter(tab => tab !== overview),
        { path: batches.path + '/:item', name: 'hour-batch', component: () => import('./hours/HourBatchDetail.vue'),
          meta: { tab: batches.name, keyByItem: true } },
        { path: 'attendance', redirect: to => ({ name: incidents.name, params: to.params, query: to.query }) },
      ],
    },
  ],
});

export function managedSource({ managed_q, page }: LocationQuery) {
  return { managed_q, page };
}

// 同一活动内切换业务筛选时保留管理列表的检索来源。
router.beforeEach((to, from) => {
  if (!from.meta.organizer || !to.meta.organizer || !from.params.id || to.params.id !== from.params.id) return;
  const missing = Object.entries(managedSource(from.query)).filter(([key, value]) => value && to.query[key] == null);
  if (missing.length) return { path: to.path, query: { ...to.query, ...Object.fromEntries(missing) }, hash: to.hash };
});
