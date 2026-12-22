<script setup lang="ts">
import { dateWindow, localDateTime, validDate, validUnit, windowLabel } from '@hongyan/contracts/calendar';
import { searchLength } from '@hongyan/contracts/fields';
import { capacityUnit, campuses, occurrences, publicActivityStatuses, serviceDates, serviceDateText, serviceSlotText, weeklySlotText } from '@hongyan/contracts/activity';
import { hasStudentAccess } from '../identity';
const UiSelect = defineAsyncComponent(() => import('@hongyan/ui/UiSelect.vue'));
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, provide, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router';
import {
  listActivities,
  getActivity,
  type Activity,
  type Profile,
  type Registration,
} from '@hongyan/contracts';
import { activityPrimaryStatus, phaseLabels, phaseOptions, statusLabels } from '@hongyan/ui/activityDisplay';
import UiIcon from '@hongyan/ui/UiIcon.vue';
const ActivityDetail = defineAsyncComponent(() => import('./ActivityDetail.vue'));
const ServiceCalendar = defineAsyncComponent(() => import('@hongyan/ui/ServiceCalendar.vue'));
import { signupDenied, useActivityRead } from './useActivityRead';
import { pageNumber } from '@hongyan/ui/usePageRead';
import Pager from '@hongyan/ui/Pager.vue';

const props = defineProps<{ profile: Profile }>();
const route = useRoute(),
  router = useRouter();
const search = ref('');
const filtersOpen = ref(false);
const narrow = window.matchMedia('(max-width: 700px)');
const calendarHidden = window.matchMedia('(max-width: 1119px), (pointer: coarse)');
const showFilters = ref(!narrow.matches), showCalendar = ref(!calendarHidden.matches);
function resize() {
  showFilters.value = !narrow.matches;
  showCalendar.value = !calendarHidden.matches;
}
const page = computed(() => pageNumber(route.query.page));
const selectedDay = computed(() => (validDate(route.query.date) ? route.query.date : ''));
const unit = computed(() => (validUnit(route.query.unit) ? route.query.unit : 'day'));
const range = computed(() =>
  selectedDay.value ? dateWindow(selectedDay.value, unit.value) : undefined,
);
const campus = computed(() => (typeof route.query.campus === 'string' ? route.query.campus : ''));
const publicStatuses = publicActivityStatuses.map(value => ({ value, label: statusLabels[value] }));
const phase = computed(() =>
  Object.hasOwn(phaseLabels, String(route.query.phase))
    ? (route.query.phase as keyof typeof phaseLabels)
    : undefined,
);
const status = computed(() => publicActivityStatuses.find(value => value === route.query.status) ?? 'published');
const filtersSet = computed(() => campus.value || phase.value || selectedDay.value || route.query.ongoing || status.value !== 'published');
const listQuery = computed(() => ({
  ...route.query,
  item: undefined,
  slot: undefined,
  detail: undefined,
  view: undefined,
}));
const { list, detail, changing, loading, error, load, clear } = useActivityRead(async signal => {
  if (route.params.id) {
    const { data } = await getActivity({
      path: { id: String(route.params.id) },
      query: { scope: route.query.scope === 'mine' ? 'mine' : undefined },
      signal, throwOnError: true,
    });
    return data.data;
  }
  const { data } = await listActivities({
    query: {
      scope: 'public', page: page.value, status: status.value,
      q: String(route.query.q || '') || undefined,
      campus: campus.value || undefined,
      registration_phase: phase.value,
      is_ongoing: route.query.ongoing ? true : undefined,
      from: range.value && new Date(range.value.start).toISOString(),
      to: range.value && new Date(range.value.end).toISOString(),
    },
    signal, throwOnError: true,
  });
  return data.data;
});
const deniedProfile = shallowRef<Profile>();
provide(signupDenied, id => {
  if (id !== detail.value?.id) return;
  deniedProfile.value = props.profile;
  clear();
  error.value = '当前身份无法办理报名，请重新核对';
  window.dispatchEvent(new Event('hongyan-roles-changed'));
});
// 列表只预览获批简介，报名表必须等本人详情。
const visibleDetail = computed(() => detail.value ?? (!error.value
  ? list.value?.items.find(row => row.id === route.params.id) : undefined));
function serviceSummary(row: Activity) {
  const schedule = row.schedule;
  const { duration_start_date: firstDay, duration_end_date: end } = serviceDates(schedule);
  const dates = firstDay && firstDay === end ? '' : serviceDateText(schedule);
  if (!schedule || schedule.schedule_type === 'date_range') return { row, firstDay, time: dates };
  if (schedule.schedule_type === 'continuous')
    return { row, firstDay, time: serviceSlotText(schedule.starts_at, schedule.ends_at, dates ? undefined : firstDay) };
  if (schedule.schedule_type === 'weekly' && dates) {
    const slot = schedule.weekly_slots[0];
    const rule = slot && weeklySlotText(slot) + (schedule.weekly_slots.length > 1 ? ' 等' : '');
    return { row, firstDay, time: [dates, rule].filter(Boolean).join(' · ') };
  }
  const slots = schedule.schedule_type === 'custom' ? schedule.slots : Array.from(occurrences(schedule), s => s.slot);
  const first = slots[0];
  const time = first && serviceSlotText(first.starts_at, first.ends_at, firstDay) +
    (slots.length > 1 ? ' 等 ' + slots.length + ' 段' : '');
  return { row, firstDay, time: [dates, time].filter(Boolean).join(' · ') };
}
const cards = computed(() => list.value?.items.map(serviceSummary) ?? []);
let origin: { id: string; top: number; path: string } | undefined;
function rememberScroll(id: string) {
  origin = { id, top: window.scrollY, path: route.fullPath };
}
function filter(changes: LocationQueryRaw) {
  const target = { path: '/', query: { ...listQuery.value, ...changes, page: undefined } };
  return router.resolve(target).fullPath === route.fullPath ? load() : router.push(target);
}
const submitted = ref(false);
watch(detail, () => { submitted.value = false; }, { flush: 'sync' });
function applied(records: Registration[]) {
  if (!detail.value || !records.length || records.some(record => record.activity_id !== detail.value?.id)) return;
  const own = new Map((detail.value.my_registrations ?? []).map(row => [row.id, row]));
  for (const record of records) own.set(record.id, record);
  detail.value = { ...detail.value, my_registrations: [...own.values()], ...(detail.value.registration_mode !== 'batch' && { my_registration_status: records[0].status }) };
  submitted.value = true;
  void load();
}
watch(() => route.fullPath, async path => {
  search.value = String(route.query.q ?? '');
  await nextTick();
  if (path !== route.fullPath) return;
  if (!route.params.id && origin?.path === path) {
    window.scrollTo(0, origin.top);
    const entry = document.getElementById('public-' + origin.id);
    entry?.focus({ preventScroll: true });
    entry?.scrollIntoView({ block: 'nearest' });
    origin = undefined;
  } else window.scrollTo(0, 0);
}, { immediate: true });
watch(() => hasStudentAccess(props.profile) && props.profile.student?.id, () => {
  clear();
  void load();
}, { flush: 'sync' });
onMounted(() => {
  narrow.addEventListener('change', resize);
  calendarHidden.addEventListener('change', resize);
});
onUnmounted(() => {
  narrow.removeEventListener('change', resize);
  calendarHidden.removeEventListener('change', resize);
});
const inputValue = (e: Event) => (e.target as HTMLInputElement).value;
</script>
<template>
  <template v-if="route.params.id">
    <p v-if="detail && error" role="alert">
      {{ submitted ? '报名已提交，详情刷新失败，无需重复报名' : error }} <button @click="load">重新读取详情</button>
    </p>
    <ActivityDetail
      v-if="visibleDetail"
      :activity="visibleDetail"
      :key="visibleDetail.id" :preview="!detail"
      :refreshing="loading || !!error" :student="profile.student" @refresh="load"
      @applied="applied"
      :show-registrations="profile !== deniedProfile && hasStudentAccess(profile)"
    />
    <template v-else>
      <RouterLink class="back-link" :to="{ path: '/', query: listQuery }"
        ><UiIcon name="ArrowLeft" />返回活动列表</RouterLink
      >
      <h1>活动详情</h1>
      <p v-if="loading" role="status">正在读取…</p>
      <p v-else-if="error" role="alert">{{ error }} <button @click="load()">重试</button></p>
    </template>
  </template>
  <template v-else>
    <header class="page-heading discover-heading">
      <h1>活动发现</h1>
    </header>
    <div class="discovery">
      <section class="results" aria-label="公开活动">
        <div class="filters">
          <form
            class="search-form"
            role="search"
            @submit.prevent="filter({ q: search.trim() || undefined })"
          >
            <label class="search-field"
              ><UiIcon name="Search" /><span class="sr-only">查找活动</span>
              <input
                type="search" :maxlength="searchLength"
                placeholder="搜索活动名称或编号"
                v-model="search"
                @search="!search && filter({ q: undefined })"
              /> </label
            ><button class="primary">搜索</button>
          </form>
          <button
            class="mobile-filter quiet compact"
            :aria-expanded="filtersOpen"
            aria-controls="activity-filters"
            @click="filtersOpen = !filtersOpen"
          >
            <UiIcon name="Filter" />筛选<span
              v-if="filtersSet"
              >（已设置）</span
            ><UiIcon name="ArrowDown" />
          </button>
          <div v-if="showFilters || filtersOpen" id="activity-filters" class="filter-row" :class="{ opened: filtersOpen }">
            <label
              >校区<input
                type="text"
                class="campus-filter" list="campus-options"
                placeholder="全部校区"
                :value="campus"
                @change="filter({ campus: inputValue($event).trim() || undefined })"
            /></label>
            <datalist id="campus-options">
              <option v-for="campusName in campuses" :key="campusName" :value="campusName" />
            </datalist>
            <label
              >报名阶段<UiSelect
                label="报名阶段"
                :model-value="phase || ''"
                :options="phaseOptions"
                @update:model-value="filter({ phase: $event || undefined })"
            /></label>
            <label
              >活动状态<UiSelect
                label="活动状态"
                :model-value="status"
                :options="publicStatuses"
                @update:model-value="filter({ status: $event })"
            /></label>
            <label class="ongoing"
              ><input
                type="checkbox"
                :checked="!!route.query.ongoing"
                @change="filter({ ongoing: route.query.ongoing ? undefined : '1' })"
              />进行中</label
            >
            <label class="mobile-date"
              >服务日期<input
                type="date"
                :value="selectedDay"
                @change="filter({ date: inputValue($event) || undefined, unit: undefined })"
            /></label>
          </div>
        </div>
        <div class="result-heading">
          <h2>公开活动</h2>
          <span v-if="loading" role="status">正在读取活动…</span>
          <span v-else-if="list && !error">共 {{ list.total }} 项</span>
          <button
            v-if="filtersSet || route.query.q"
            class="quiet compact reset"
            @click="router.push('/')"
          >
            清除筛选
          </button>
        </div>
        <p v-if="selectedDay" class="date-filter">
          <UiIcon name="Calendar" />{{
            unit !== 'day'
              ? windowLabel(range!.start, range!.end, unit)
              : selectedDay
          }}<button
            class="quiet"
            aria-label="清除服务日期"
            @click="filter({ date: undefined, unit: undefined })"
          >
            <UiIcon name="Close" />
          </button>
        </p>
        <p v-if="error" role="alert">{{ error }} <button @click="load()">重试</button></p>
        <div v-else-if="!loading && !cards.length" class="empty-state">
          <UiIcon name="Search" />
          <p>暂无匹配的公开活动</p>
        </div>
        <ul v-else-if="cards.length" class="activity-list" :aria-busy="loading" :inert="changing">
          <li v-for="{ row, firstDay, time } in cards" :key="row.id">
            <time
              class="date-tile"
              v-if="firstDay"
              :datetime="firstDay"
              :title="'活动开始日期 ' + firstDay"
            >
              <span>{{ Number(firstDay.slice(5, 7)) }} 月</span
              ><strong>{{ firstDay.slice(8) }}</strong>
            </time>
            <div class="activity-entry">
              <div class="activity-title">
                <RouterLink
                  :id="'public-' + row.id"
                  :to="{ path: '/activities/' + row.id, query: listQuery }"
                  @click="rememberScroll(row.id)"
                  >{{ row.title }}</RouterLink
                >
                <span
                  v-if="row.registration_phase"
                  class="state-chip"
                  :class="{ neutral: !row.is_ongoing && row.registration_phase !== 'open' }"
                  >{{ activityPrimaryStatus(row) }}</span
                >
              </div>
              <p class="entry-description" v-if="row.description">{{ row.description }}</p>
              <div class="meta-line">
                <span v-if="row.location || row.campus"
                  ><UiIcon name="Location" />{{
                    [row.campus, row.location].filter(Boolean).join(' · ')
                  }}</span
                >
                <span v-if="time"><UiIcon name="Calendar" />{{ time }}</span>
              </div>
              <div class="entry-foot">
                <span v-if="row.status === 'published' && row.registration_closes_at">
                  报名截止 <time :datetime="row.registration_closes_at">{{ localDateTime(row.registration_closes_at) }}</time>
                </span>
                <span>录取名额 {{ row.capacity }} {{ capacityUnit(row) }}</span>
              </div>
            </div>
            <UiIcon name="ArrowRight" class="entry-arrow" />
          </li>
        </ul>
        <Pager
          v-if="list && !error && list.total > list.page_size"
          :page="page"
          :size="list.page_size"
          :total="list.total"
          @change="p => router.push({ query: { ...listQuery, page: p } })"
        />
      </section>
      <ServiceCalendar v-if="showCalendar"
        class="desktop-calendar"
        :selected="selectedDay"
        @select="(date) => filter({ date: date || undefined, unit: undefined })"
      />
    </div>
  </template>
</template>
<style scoped>
.discover-heading {
  border-bottom: 1px solid var(--line);
  padding-bottom: 20px;
}
.discovery {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 254px;
  align-items: start;
  gap: clamp(22px, 3vw, 48px);
}
.filters {
  padding: 16px;
  border-radius: var(--radius);
  background: var(--surface);
}
.search-form {
  display: flex;
  gap: 8px;
}
.search-field {
  flex: 1;
}
.search-form button {
  padding-inline: 20px;
}
.filter-row {
  --select-width: 7rem;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 18px;
  margin-top: 14px;
}
.filter-row label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--muted);
}
.filter-row .ongoing {
  gap: 0;
}
.campus-filter {
  width: 94px;
}
@media (max-width: 700px) {
  .campus-filter {
    width: 100%;
  }
}
.filter-row .mobile-date,
.mobile-filter {
  display: none;
}
.result-heading {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-top: 26px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--line);
}
.result-heading h2 {
  margin: 0;
  font-size: 18px;
}
.result-heading span,
.entry-foot {
  color: var(--muted);
  font-size: 13px;
}
.reset {
  margin-left: auto;
}
.date-filter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: var(--yellow-tint);
  padding-left: 8px;
  border-radius: 4px;
  font-size: 13px;
}
.date-filter button {
  min-height: 28px;
  width: 28px;
  padding: 0;
}
.date-filter .ui-icon {
  width: 14px;
  height: 14px;
}
.activity-list {
  list-style: none;
  padding: 0;
  margin: 0;
}
.activity-list li {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 18px;
  padding: 20px 4px;
  border-bottom: 1px solid var(--line);
}
.activity-list li:hover {
  background: #fafcff;
}
.activity-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.activity-title a {
  color: var(--ink);
  font-size: 18px;
  font-weight: 650;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.activity-title a:hover {
  color: var(--brand);
}
.activity-title a::after {
  content: '';
  position: absolute;
  inset: 0;
}
.date-tile {
  width: 56px;
  flex: none;
  text-align: center;
  border: 1px solid #d5e1f4;
  border-radius: 6px;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}
.date-tile span {
  display: block;
  background: var(--brand-tint);
  color: var(--brand);
  font-size: 12px;
  font-weight: 600;
  padding: 2px;
}
.date-tile strong {
  display: block;
  font-size: 25px;
  font-weight: 620;
  line-height: 1.35;
}
.activity-entry {
  min-width: 0;
  flex: 1;
}
.entry-description {
  margin: 5px 0 9px;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.meta-line {
  margin-block: 8px;
}
.meta-line > span { min-width: 0; overflow-wrap: anywhere; }
.entry-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
}
.entry-arrow {
  align-self: center;
  color: var(--brand);
  width: 15px;
  height: 15px;
}
@media (max-width: 1119px), (pointer: coarse) {
  .discovery {
    display: block;
  }
  .desktop-calendar {
    display: none;
  }
  .filter-row .mobile-date {
    display: inline-flex;
  }
}
@media (max-width: 700px) {
  .discover-heading {
    margin-bottom: 14px;
    padding-bottom: 14px;
  }
  .filters {
    padding: 12px;
  }
  .mobile-filter {
    display: inline-flex;
    margin-top: 3px;
    min-height: 44px;
    padding-inline: 0;
  }
  .mobile-filter .ui-icon:last-child {
    width: 12px;
  }
  .filter-row {
    display: none;
  }
  .filter-row.opened {
    --select-width: 100%;
    margin-top: 3px;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
  }
  .filter-row label:not(.ongoing) {
    flex-direction: column;
    align-items: stretch;
    gap: 3px;
  }
  .filter-row .ongoing {
    order: 1;
    padding-top: 19px;
    min-height: 44px;
  }
  .result-heading {
    margin-top: 20px;
  }
  .activity-list li {
    gap: 10px;
    padding: 16px 0;
  }
  .date-tile {
    width: 44px;
  }
  .date-tile strong {
    font-size: 22px;
  }
  .activity-title a {
    font-size: 17px;
  }
  .entry-arrow {
    display: none;
  }
}
</style>
