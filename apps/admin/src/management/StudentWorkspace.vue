<script setup lang="ts">
import { computed, defineAsyncComponent, h } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getStudentWorkspace, type GetStudentWorkspaceResponse, type Profile, type Student } from '@hongyan/contracts';
import { onPageReturn, useListEntry } from '@hongyan/ui/onPageReturn';
import { usePageRead } from '@hongyan/ui/usePageRead';

const panelState = {
  delay: 0,
  loadingComponent: () => h('p', { role: 'status' }, '正在加载学生分区…'),
  errorComponent: () => h('p', { role: 'alert' }, [
    '分区加载失败，请检查网络后重试。 ',
    // 重新打开当前文档也能恢复浏览器已缓存的模块加载失败，网址和返回位置保持有效。
    h('button', { type: 'button', onClick: () => window.location.reload() }, '重新加载当前分区'),
  ]),
};
const AccountLookup = defineAsyncComponent({ ...panelState, loader: () => import('./AccountLookup.vue') });
const HourLedger = defineAsyncComponent({ ...panelState, loader: () => import('@hongyan/ui/HourLedger.vue') });

const props = defineProps<{ profile: Profile }>();
const route = useRoute(), router = useRouter();
const id = computed(() => String(route.params.item));
const tab = computed(() => route.meta.studentTab);
const back = computed(() => {
  const origin = route.query.students;
  return typeof origin === 'string' && /^\/manage\/students(?:\?|$)/.test(origin) ? origin : '/manage/students';
});
const origin = useListEntry();
const returnLink = computed(() => ({ path: '/manage/students', query: router.resolve(back.value).query, state: origin.value }));
// 同账号聚焦时由 onPageReturn 复核一次，身份对象刷新不应再重置当前学生的台账。
const { data, error, loading, refresh } = usePageRead<GetStudentWorkspaceResponse['data']>(
  () => [id.value, props.profile.account_id, ...props.profile.roles].join('/'),
  async signal => {
    const result = (await getStudentWorkspace({ path: { id: id.value }, signal, throwOnError: true })).data.data;
    // 启停写入可能先于旧的焦点复核返回，权限仍取自本次复核。
    const current = data.value?.student;
    if (current?.id === result.student.id && current.version > result.student.version) result.student = current;
    return result;
  },
  () => window.dispatchEvent(new Event('hongyan-roles-changed')));
onPageReturn(() => { void refresh(false); });
const person = computed(() => data.value?.student);
function studentSaved(student: Student) {
  if (data.value?.student.id === student.id && student.version >= data.value.student.version)
    data.value = { ...data.value, student };
}
function section(name: string) {
  return { path: '/manage/students/' + id.value + '/' + name, query: { students: back.value }, state: { listOrigin: origin.value } };
}
</script>
<template>
  <RouterLink class="back-link" :to="returnLink">返回学生档案</RouterLink>
  <p v-if="error" role="alert">{{ error }} <button @click="refresh()">重读档案</button></p>
  <section v-else-if="person && data" class="reading-area">
    <h1>{{ person.name }} · 学生详情</h1>
    <p>{{ person.student_no }} · {{ person.status === 'active' ? '账号启用' : '账号停用' }}</p>
    <nav class="section-nav" aria-label="学生详情分区">
      <RouterLink :to="section('detail')">档案资料</RouterLink>
      <RouterLink v-if="data.can_manage" :to="section('account')">账号与角色</RouterLink>
      <RouterLink :to="section('hours')">时长台账</RouterLink>
    </nav>
    <template v-if="tab === 'profile'">
      <dl class="detail-fields">
        <dt>年级</dt><dd>{{ person.grade ? person.grade + '级' : '—' }}</dd>
        <dt>班级</dt><dd>{{ person.class_name || '—' }}</dd>
        <dt>学院</dt><dd>{{ person.college || '—' }}</dd>
      </dl>
      <RouterLink v-if="data.can_manage" class="button" :to="{ path: '/manage/students/' + person.student_no + '/edit',
        query: { students: back, workspace: person.id }, state: { listOrigin: origin } }">修正资料</RouterLink>
    </template>
    <fieldset v-else-if="tab === 'account' && data.can_manage" class="student-account" :disabled="loading">
      <AccountLookup :key="person.account_id" :profile="profile" :embedded-account-id="person.account_id" @student-saved="studentSaved" />
    </fieldset>
    <HourLedger v-else-if="tab === 'hours'" :key="person.id" :exports-paused="loading" :scope="{ type: 'admin_student_hours', student_id: person.id }"
      :title="person.name + ' · 时长台账'" batch-base="/hours" group-base="/manage/corrections" @denied="refresh()" />
    <p v-else role="alert">当前身份无法办理该账号。</p>
  </section>
  <p v-else role="status">正在读取学生档案…</p>
</template>
<style scoped>
.student-account { border: 0; padding: 0; margin: 0; min-width: 0; }
</style>
