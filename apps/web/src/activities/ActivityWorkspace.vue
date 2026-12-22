<script setup lang="ts">
import { pageSize, participantLimit } from '@hongyan/contracts/fields';
import { isUnpublishedDraft, serviceDateText } from '@hongyan/contracts/activity';
import ActivityLifecycle from '@hongyan/ui/ActivityLifecycle.vue';
import { onPageReturn, useListOrigin } from '@hongyan/ui/onPageReturn';
import ActivityMemberListView from '@hongyan/ui/ActivityMemberListView.vue';
import TransferOwner from './TransferOwner.vue';
import AddCollaborator from './AddCollaborator.vue';
import { peopleHandoff, type PeopleSelection, type PeoplePurpose, type RosterFilters } from '../registrations/people-handoff';
import { computed, provide, onUnmounted, ref, watch } from 'vue';
import { message, noAccess } from '@hongyan/ui/usePageRead';
import UiIcon from '@hongyan/ui/UiIcon.vue';

import { useRoute, useRouter, type HistoryState } from 'vue-router';
import { activityGroups, activityNotices, corrections, edit, incidents, managed, managedSchedule, managedSource, overview } from '../router';
import {
  getActivityMembers, listActivityParticipants,
  getManagedActivity,
  type ManagedActivityDetail,
  type ActivityMemberList,
  type Profile,
} from '@hongyan/contracts';

const props = defineProps<{ profile: Profile }>();
const route = useRoute(), router = useRouter();
const origin = window.history.state?.scheduleReturn;
const scheduleReturn = typeof origin === 'string' && router.resolve(origin).name === managedSchedule.name ? origin : undefined;
const listOrigin = route.meta.listOrigin as HistoryState | undefined;
useListOrigin();
const sourceQuery = computed(() => managedSource(route.query));
const tab = computed(() => route.meta.tab ?? route.name);
const isEditor = computed(() => tab.value === edit.name);
const isTeam = computed(() => tab.value === overview.name);
const group = computed(() => activityGroups.find(group => group.links.some(link => link.name === tab.value)));
function destination(name: string) {
  return { name, params: { id: route.params.id }, query: sourceQuery.value };
}
const detail = ref<ManagedActivityDetail>();
const activity = computed(() => detail.value?.activity);
const editingOnly = computed(() => !!activity.value && isUnpublishedDraft(activity.value));
watch([editingOnly, () => route.fullPath], ([limited]) => {
  if (limited && activity.value?.id === route.params.id && !isEditor.value)
    void router.replace({ name: edit.name, query: route.query,
      state: scheduleReturn ? { scheduleReturn } : undefined });
});
function showDetail(next: ManagedActivityDetail) {
  if (
    next.activity.id === route.params.id &&
    next.activity.version >= (activity.value?.version ?? 0)
  )
    detail.value = next;
}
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
    const from = tab.value === activityNotices.name ? 'notice' : 'roster';
    const turn = generation;
    const current = () => generation === turn && stillCurrent() && activity.value?.id === activityId && self.value &&
      actorId === props.profile.account_id && !verifying.value && !error.value;
    if (!activityId || !current()) return;
    const ids = [...new Set(studentIds)];
    const people: PeopleSelection['people'] = [];
    const size = Math.min(participantLimit, pageSize.maximum);
    for (let i = 0; i < ids.length; i += size) {
      const { data } = await listActivityParticipants({ path: { id: activityId },
        query: { student_ids: ids.slice(i, i + size).join(','), page_size: size,
          purpose: purpose === 'incidents' ? 'incident' : undefined }, throwOnError: true });
      if (!current()) return;
      people.push(...data.data.items.filter(person => purpose === 'incidents' || person.has_active_registration));
    }
    if (!people.length) throw new Error('所选人员已不在本次可办理范围，请重新核对名单');
    const selection: PeopleSelection = { from, people, removed: ids.length - people.length };
    const next = { purpose, activityId, actorId, selection };
    handoff = next;
    if (filters) rosterFilters = filters;
    let opened = false;
    try {
      opened = !await router.push(purpose === 'notice'
        ? { ...destination(activityNotices.name), query: { ...sourceQuery.value, compose: '1' } }
        : destination(incidents.name));
    } finally {
      if (!opened && handoff === next) {
        handoff = undefined;
        if (filters) rosterFilters = undefined;
      }
    }
  },
  take(purpose) {
    const next = handoff;
    handoff = undefined;
    if (next?.purpose === purpose && next.activityId === route.params.id && next.actorId === props.profile.account_id)
      return next.selection;
  },
});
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
function clearWorkspace() {
  rosterFilters = undefined;
  handoff = undefined;
  detail.value = undefined;
  team.value = { items: [], version: 0 };
  transferTarget.value = '';
  lifecycleNotice.value = '';
}
async function load(clear = true) {
  const turn = ++generation;
  verifying.value = true;
  if (clear) {
    access.value = 'unknown';
    clearWorkspace();
  }
  error.value = '';
  try {
    const path = { id: String(route.params.id) };
    function revoke() {
      if (turn !== generation) return;
      generation++;
      verifying.value = false; error.value = '';
      access.value = access.value === 'member' || access.value === 'lost' ? 'lost' : 'unavailable';
      clearWorkspace();
      window.dispatchEvent(new Event('hongyan-roles-changed'));
    }
    function checked<T>(request: Promise<T>) {
      return request.catch(reason => {
        if (noAccess(reason)) revoke();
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
    if (turn === generation) error.value = message(e);
    return false;
  } finally {
    if (turn === generation) verifying.value = false;
  }
}
const refresh = () => load(false);
function recheckAccess() {
  if (tab.value === activityNotices.name) clearWorkspace();
  void refresh();
}
function refreshLifecycle(notice?: string) {
  if (notice) lifecycleNotice.value = notice;
  void refresh();
}
watch([() => route.params.id, () => props.profile.account_id], () => load(), { immediate: true });
onPageReturn(refresh);
onUnmounted(() => { generation++; });
</script>
<template>
  <RouterLink class="back-link" :to="backSchedule || { name: managed.name, query: { page: sourceQuery.page, q: sourceQuery.managed_q },
    state: listOrigin }"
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
    <nav v-if="!editingOnly && group" class="workspace-nav" aria-label="活动工作区">
      <div class="groups">
        <RouterLink v-for="entry in activityGroups" :key="entry.label" :to="destination(entry.start.name)"
          :aria-current="entry === group ? 'location' : undefined">{{ entry.label }}</RouterLink>
      </div>
      <div class="section-nav" role="group" :aria-label="group.label">
        <RouterLink v-for="link in group.links" :key="link.name" :to="destination(link.name)"
          :class="{ current: tab === link.name }" :aria-current="tab === link.name ? 'page' : undefined">{{ link.label }}</RouterLink>
      </div>
    </nav>
    <p v-if="lifecycleNotice" class="notice" role="status">{{ lifecycleNotice }}</p>
    <RouterView v-if="isEditor || (!editingOnly && !isTeam)" v-slot="{ Component }">
      <component
        :is="Component"
        @denied="recheckAccess"
        :writes-paused="verifying || !!error"
        v-bind="{
          ...(isEditor && { snapshot: detail, onLoaded: showDetail }),
          ...(tab === activityNotices.name && { canPublishGathering: activity.status === 'published' }),
          ...(tab === corrections.name && { accountId: profile.account_id }),
        }"
        :key="[profile.account_id, route.params.id, route.meta.keyByItem ? route.params.item : ''].join('/')"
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
    <ActivityLifecycle v-if="detail && (isTeam || isEditor)" :key="activity.id"
      :detail="detail" :paused="verifying || !!error" @refresh="refreshLifecycle" />
  </template>
</template>

<style scoped>
.activity-meta {
  color: var(--muted);
  font-size: 14px;
  margin: 0 0 16px;
}
.groups {
  display: flex;
  flex-wrap: wrap;
  background: var(--surface);
  border-radius: var(--radius);
}
.groups a {
  flex: 1 1 7em;
  display: grid;
  place-items: center;
  min-height: 44px;
  color: var(--muted);
  font-weight: 550;
  text-decoration: none;
  border-radius: var(--radius);
}
.groups a:hover { background: var(--brand-tint); }
.groups a[aria-current] { color: white; background: var(--brand); }
.section-nav { margin: 0 0 16px; gap: 0 24px; }
@media (max-width: 700px) {
  .groups a { flex: 1 1 max-content; padding-inline: 5px; font-size: 14px; }
  .activity-meta, .section-nav { margin-bottom: var(--space-8); }
  .section-nav { gap: 0; }
  .section-nav a {
    flex: 1;
    justify-content: center;
    font-size: 14px;
    text-align: center;
    text-wrap: balance;
  }
}
</style>
