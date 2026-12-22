import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import '@hongyan/ui/theme.css';
import '@hongyan/ui/pages.css';
import App from './App.vue';
import { navigation as nav } from './navigation';
import BasicLayout from './layouts/BasicLayout.vue';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      component: BasicLayout,
      children: [
        ...Object.entries(nav).map(([section, item]) => ({
          path: item.to + ('suffix' in item ? item.suffix : ''),
          component: item.component,
          props: 'props' in item ? item.props : false,
          meta: { section, profile: 'profile' in item && item.profile },
        })),
        { path: 'manage/imports/:item?', component: () => import('./management/StudentImports.vue'), meta: { section: 'students', title: '学生建档导入' } },
        { path: nav.teams.to + '/historical', component: () => import('./activities/HistoricalActivity.vue'), meta: { section: 'teams', title: '历史活动建档' } },
        { path: nav.teams.to + '/:id', component: () => import('./activities/TeamDetail.vue'), props: true, meta: { section: 'teams' } },
        { path: nav.students.to + '/:studentNo/edit', component: () => import('./management/StudentProfileEdit.vue'), meta: { section: 'students', title: '修正学生资料', profile: true } },
        ...[['detail', 'profile', '学生详情'], ['account', 'account', '学生账号'], ['hours', 'hours', '学生时长']].map(([path, studentTab, title]) => ({
          path: nav.students.to + '/:item/' + path, component: () => import('./management/StudentWorkspace.vue'),
          meta: { section: 'students', title, studentTab, profile: true },
        })),
      ],
    },
  ],
});

createApp(App).use(router).mount('#app');