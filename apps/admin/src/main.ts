import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import '@hongyan/ui/theme.css';
import '@hongyan/ui/pages.css';
import App from './App.vue';
import { navigation as nav } from './navigation';
import BasicLayout from './layouts/BasicLayout.vue';

const reviews = () => import('./activities/ReviewPage.vue');
const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      component: BasicLayout,
      children: [
        { path: '', component: reviews, meta: { section: 'inbox', profile: true } },
        { path: 'schedule', component: () => import('@hongyan/ui/SchedulePage.vue'), props: { scope: 'all' }, meta: { section: 'schedule' } },
        { path: nav.hours.to + '/:id?', component: () => import('./hours/HourReview.vue'), meta: { section: 'hours', profile: true } },
        { path: nav.reviews.to + '/:id?', component: reviews, meta: { section: 'reviews', profile: true } },
        { path: 'manage/imports/:item?', component: () => import('./management/StudentImports.vue'), meta: { section: 'students', title: '学生建档导入' } },
        { path: 'manage/teams', component: () => import('./activities/TeamsPage.vue'), meta: { section: 'teams' } },
        { path: 'manage/teams/historical', component: () => import('./activities/HistoricalActivity.vue'), meta: { section: 'teams', title: '历史活动建档' } },
        { path: 'manage/teams/:id', component: () => import('./activities/TeamDetail.vue'), props: true, meta: { section: 'teams' } },
        { path: 'manage/accounts/:item?', component: () => import('./management/AccountLookup.vue'), meta: { section: 'accounts', profile: true } },
        { path: 'manage/students', component: () => import('./management/StudentsPage.vue'), meta: { section: 'students' } },
        { path: 'manage/students/:studentNo/edit', component: () => import('./management/StudentProfileEdit.vue'), meta: { section: 'students', title: '修正学生资料', profile: true } },
        ...[['detail', 'profile', '学生详情'], ['account', 'account', '学生账号'], ['hours', 'hours', '学生时长']].map(([path, studentTab, title]) => ({
          path: 'manage/students/:item/' + path, component: () => import('./management/StudentWorkspace.vue'),
          meta: { section: 'students', title, studentTab, profile: true },
        })),
        { path: 'manage/audit', component: () => import('./management/AuditPage.vue'), meta: { section: 'audit' } },
        { path: nav.corrections.to + '/:item?', component: () => import('@hongyan/ui/HourCorrectionGroups.vue'), props: { admin: true }, meta: { section: 'corrections', profile: true } },
        { path: nav.appeals.to + '/:item?', component: () => import('@hongyan/ui/HourAppeals.vue'), props: { mode: 'admin' }, meta: { section: 'appeals' } },
        { path: nav.incidents.to, component: () => import('@hongyan/ui/HourIncidents.vue'), props: { mode: 'admin' }, meta: { section: 'incidents' } },
        { path: 'manage/failures/:item?', component: () => import('./management/NotificationFailures.vue'), meta: { section: 'failures' } },
      ],
    },
  ],
});

createApp(App).use(router).mount('#app');