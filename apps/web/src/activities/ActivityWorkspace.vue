<script setup lang="ts">
import { isUnpublishedDraft, serviceDateText } from '@hongyan/contracts/activity';
import ActivityLifecycle from '@hongyan/ui/ActivityLifecycle.vue';
import { useListOrigin } from '@hongyan/ui/onPageReturn';
import ActivityMemberListView from '@hongyan/ui/ActivityMemberListView.vue';
import TransferOwner from './TransferOwner.vue';
import AddCollaborator from './AddCollaborator.vue';
import { peopleHandoff, type PeopleSelection, type PeoplePurpose, type RosterFilters } from '../registrations/people-handoff';
import { computed, provide, onMounted, onUnmounted, ref, watch } from 'vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';

import { useRoute, useRouter } from 'vue-router';
import {
  ApiError,
  getActivityMembers, listActivityParticipants,
  getManagedActivity,
  type ManagedActivityDetail,
  type ActivityMemberList,
  type Profile,
} from '@hongyan/contracts';

const props = defineProps<{ profile: Profile }>();
const route = useRoute(), router = useRouter();
const origin = window.history.state?.scheduleReturn;
const scheduleReturn =
  typeof origin === 'string' && /^\/managed-schedule(?:\?|$)/.test(origin) ? origin : undefined;
const base = computed(() => '/managed/' + route.params.id);
const detail = ref<ManagedActivityDetail>();
const activity = computed(() => detail.value?.activity);
const editingOnly = computed(() => !!activity.value && isUnpublishedDraft(activity.value));
watch([editingOnly, () => route.fullPath], ([limited]) => {
  if (limited && activity.value?.id === route.params.id && route.name !== 'activity-edit')
    void router.replace({ path: base.value + '/edit', query: route.query,
      state: scheduleReturn ? { scheduleReturn } : undefined });
});
function showDetail(next: ManagedActivityDetail) {
  if (
    next.activity.id === route.params.id &&
    next.activity.version >= (activity.value?.version ?? 0)
  )
    detail.value = next;
}
const groups = [
  { name: '活动设置', links: [['', '活动团队'], ['edit', '编辑与送审']] },
  { name: '人员管理', links: [['roster', '报名名单'], ['requests', '退出与恢复'], ['incidents', '异常登记']] },
  { name: '通知与回执', links: [['notices', '活动通知']] },
  { name: '时长管理', links: [['batches', '时长批次'], ['hours', '时长台账'], ['corrections', '错账修复'], ['appeals', '时长反馈']] },
] as const;
let handoff: { purpose: PeoplePurpose; activityId: string; actorId: string; selection: PeopleSelection } | undefined;
let rosterFilters: RosterFilters | undefined;
provide(peopleHandoff, {
  restoreFilters() {
    const filters = rosterFilters;
    rosterFilters = undefined;
    return filters;
  },
  async open(purpose, studentIds, stillCurrent, filters) {
    const activityId = activity.value?.id, actorId = props.profile.account_id;
    const from = route.name === 'activity-notices' ? 'notice' : 'roster';
    const current = () => stillCurrent() && activity.value?.id === activityId && self.value &&
      actorId === props.profile.account_id && !verifying.value && !error.value;
    if (!activityId || !current()) return;
    const ids = [...new Set(studentIds)];
    const people: PeopleSelection['people'] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await listActivityParticipants({ path: { id: activityId },
        query: { student_ids: ids.slice(i, i + 100).join(','), page_size: 100 }, throwOnError: true });
      if (!current()) return;
      people.push(...data.data.items.filter(person => purpose === 'incidents' || person.has_active_registration));
    }
    if (!people.length) throw new Error('所选人员已不在本次可办理范围，请重新核对名单');
    const selection: PeopleSelection = { from, people, removed: ids.length - people.length };
    const next = { purpose, activityId, actorId, selection };
    handoff = next;
    if (filters) rosterFilters = filters;
    try {
      const failure = await router.push({ path: base.value + (purpose === 'notice' ? '/notices' : '/incidents'),
        query: { ...sourceQuery.value, ...(purpose === 'notice' && { compose: '1' }) } });
      if (failure && handoff === next) { handoff = undefined; if (filters) rosterFilters = undefined; }
    } catch (reason) {
      if (handoff === next) { handoff = undefined; if (filters) rosterFilters = undefined; }
      throw reason;
    }
  },
  take(purpose) {
    const next = handoff;
    handoff = undefined;
    if (next?.purpose === purpose && next.activityId === route.params.id && next.actorId === props.profile.account_id)
      return next.selection;
  },
});
watch([() => route.params.id, () => props.profile.account_id], () => { handoff = undefined; rosterFilters = undefined; }, { flush: 'sync' });
const team = ref<ActivityMemberList>({ items: [], version: 0 });
const members = computed(() => team.value.items);
function applyTeam(id: string, next: ActivityMemberList) {
  if (id === route.params.id && next.version >= team.value.version) team.value = next;
}
const error = ref(''), lifecycleNotice = ref('');
const access = ref<'unknown' | 'member' | 'lost' | 'unavailable'>('unknown');
const inaccessible = computed(() => access.value === 'lost' || access.value === 'unavailable');
const backSchedule = computed(() => !inaccessible.value && scheduleReturn);
const verifying = ref(false);
const sourceQuery = computed(() => ({ page: route.query.page, managed_q: route.query.managed_q }));
const originArea = route.meta.area === 'roster' || route.meta.area === 'incidents' ? route.meta.area : 'managed';
const returnTop = useListOrigin();
const gatheringPermissionProp = computed(() => route.name === 'activity-notices' ? 'canPublishGathering' : '');
const self = computed(() => members.value.find((m) => m.account_id === props.profile.account_id));
const transferTarget = ref('');
const transferMessage = computed(() => {
  if (!transferTarget.value || self.value?.member_role !== 'collaborator') return '';
  const owner = members.value.find(member => member.member_role === 'owner');
  if (!owner) return '';
  return owner.account_id === transferTarget.value ? '主负责人已交接给' + owner.display_name
    : '已核对活动成员，当前主负责人是' + owner.display_name;
});
let generation = 0;
function denyAccess() {
  rosterFilters = undefined;
  handoff = undefined;
  access.value = access.value === 'member' || access.value === 'lost' ? 'lost' : 'unavailable';
  detail.value = undefined;
  team.value = { items: [], version: 0 };
  transferTarget.value = '';
  window.dispatchEvent(new Event('hongyan-roles-changed'));
}
async function load(clear = true) {
  const turn = ++generation;
  verifying.value = true;
  if (clear) {
    lifecycleNotice.value = '';
    access.value = 'unknown';
    transferTarget.value = '';
    detail.value = undefined;
    team.value = { items: [], version: 0 };
  }
  error.value = '';
  try {
    const path = { id: String(route.params.id) };
    function revoke() {
      if (turn !== generation) return;
      generation++;
      verifying.value = false; error.value = '';
      denyAccess();
    }
    function checked<T>(request: Promise<T>) {
      return request.catch(reason => {
        if (reason instanceof ApiError && [401,403,404].includes(reason.status ?? 0)) revoke();
        throw reason;
      });
    }
    const [next, latest] = await Promise.all([
      checked(getActivityMembers({ path, throwOnError: true })).then(({ data }) => {
        if (!data.data.items.some(member => member.account_id === props.profile.account_id)) revoke();
        return data.data;
      }),
      checked(getManagedActivity({ path, throwOnError: true })).then(({ data }) => data.data),
    ]);
    if (turn !== generation) return false;
    showDetail(latest);
    applyTeam(path.id, next);
    access.value = 'member';
    return true;
  } catch (e) {
    if (turn === generation) {
      if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
        denyAccess();
      } else {
        if (e instanceof ApiError && e.status === 401) {
          detail.value = undefined;
          team.value = { items: [], version: 0 };
        }
        error.value = e instanceof Error ? e.message : '活动读取失败';
      }
    }
    return false;
  } finally {
    if (turn === generation) verifying.value = false;
  }
}
const refresh = () => load(false);
function refreshLifecycle(notice?: string) {
  if (notice) lifecycleNotice.value = notice;
  void refresh();
}
watch([() => route.params.id, () => props.profile.account_id], () => load(), { immediate: true });
onMounted(() => window.addEventListener('focus', refresh));
onUnmounted(() => {
  generation++;
  window.removeEventListener('focus', refresh);
});
</script>
<template>
  <RouterLink class="back-link" :to="backSchedule || { path: '/managed', query: { page: sourceQuery.page, q: sourceQuery.managed_q },
    state: { returnFocus: originArea + '-' + route.params.id, returnTop } }"
    ><UiIcon name="ArrowLeft" />{{ backSchedule ? '返回日程' : '返回我的管理活动' }}</RouterLink
  >
  <p v-if="error" role="alert">{{ error }} <button @click="refresh">重试</button></p>
  <p v-else-if="inaccessible" class="notice" role="alert">{{ access === 'lost'
    ? '你已不在本活动团队，个人功能不受影响' : '当前账号无法访问此活动' }}</p>
  <p v-else-if="!self" role="status">正在核验活动成员…</p>
  <template v-if="self && activity">
    <header class="section-heading">
      <h1>{{ activity.title }}</h1>
      <span class="state-chip">{{ self.member_role === 'owner' ? '主负责人' : '协作者' }}</span>
    </header>
    <p class="activity-meta meta-line">
      <span>{{ activity.activity_code }}</span
      ><span v-if="activity.campus"><UiIcon name="Location" />{{ activity.campus }}</span
      ><span><UiIcon name="Calendar" />{{ serviceDateText(activity.schedule) }}</span>
    </p>
    <nav v-if="!editingOnly" class="section-nav" aria-label="活动工作区">
      <div v-for="group in groups" :key="group.name" class="nav-group" role="group" :aria-label="group.name"
        :style="{ '--link-count': group.links.length }">
        <span>{{ group.name }}</span>
        <div>
          <RouterLink v-for="[path, label] in group.links" :key="path"
            :class="{ current: (route.meta.area ?? '') === path }"
            :aria-current="(route.meta.area ?? '') === path ? 'page' : undefined"
            :to="{ path: path ? base + '/' + path : base, query: sourceQuery }">{{ label }}</RouterLink>
        </div>
      </div>
    </nav>
    <p v-if="lifecycleNotice" class="notice" role="status">{{ lifecycleNotice }}</p>
    <ActivityLifecycle v-if="detail && (route.name === 'managed-overview' || route.name === 'activity-edit')" :key="activity.id"
      :detail="detail" :paused="verifying || !!error" @refresh="refreshLifecycle" />
    <RouterView v-if="route.name === 'activity-edit' || (!editingOnly && route.name !== 'managed-overview')" v-slot="{ Component }">
      <component
        :is="Component"
        :[gatheringPermissionProp]="activity.status === 'published'"
        @denied="refresh"
        v-bind="
          route.name === 'activity-edit'
            ? { writesPaused: verifying || !!error, snapshot: detail, onLoaded: showDetail }
            : { writesPaused: verifying || !!error,
                ...(route.name === 'activity-hour-corrections' && { accountId: profile.account_id }) }
        "
        :key="[profile.account_id, base, route.name === 'hour-batch' ? route.params.item : ''].join('/')"
      />
    </RouterView>
    <section v-else-if="!editingOnly" class="reading-area">
      <h2>活动成员</h2>
      <p v-if="transferMessage" class="notice" role="status">{{ transferMessage }}</p>
      <ActivityMemberListView :key="activity.id + self.member_role" :activity="activity" :team="team"
        :can-manage="self.member_role === 'owner'" :paused="verifying || !!error" @saved="applyTeam" @refresh="refresh" />
      <AddCollaborator v-if="self.member_role === 'owner'" :key="activity.id" :activity="activity"
        :team="team" :paused="verifying || !!error" @saved="applyTeam" @refresh="refresh" />
      <TransferOwner v-if="self.member_role === 'owner'" :key="activity.id + team.version" :activity="activity"
        :team="team" :paused="verifying || !!error" @target="transferTarget = $event" @saved="applyTeam" @refresh="refresh" />
      <p v-else>你是本活动的协作者。成员变更由主负责人或授权后台办理</p>
    </section>
  </template>
</template>

<style scoped>
.activity-meta {
  color: var(--muted);
  font-size: 14px;
  margin: 0 0 16px;
}
.section-nav {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  align-items: start;
  gap: 12px;
  margin-bottom: 16px;
}
.nav-group > span { display: block; color: var(--muted); font-weight: 600; font-size: 13px; }
.nav-group > div { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.nav-group a { font-size: var(--text-control); }
@media (max-width: 850px) {
  .section-nav { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 700px) {
  .section-nav {
    grid-template-columns: repeat(5, minmax(0, 1fr));
    border: 1px solid var(--line);
    border-radius: var(--radius);
    gap: 0;
    background: var(--surface);
  }
  .nav-group {
    grid-column: span var(--link-count);
    align-self: stretch;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .nav-group > span { padding-top: 5px; text-align: center; font-size: 12px; font-weight: 500; line-height: 1.35; text-wrap: balance; }
  .nav-group > div { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 0; }
  .nav-group:nth-child(even) { border-left: 1px solid var(--line); }
  .nav-group:nth-child(n + 3) { border-top: 1px solid var(--line); }
  .nav-group a { justify-content: center; font-size: 13px; color: var(--ink); line-height: 1.3; text-align: center; text-wrap: balance; padding-inline: 2px; }
  .nav-group a.current { color: var(--brand); background: var(--brand-tint); }
}
@media (max-width: 345px) {
  .nav-group > span { letter-spacing: -0.06em; }
}
</style>
