<script setup lang="ts">
import { searchLength } from '@hongyan/contracts/fields';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listManagedActivities } from '@hongyan/contracts';
import { onPageOverflow, pageNumber, usePageRead } from '@hongyan/ui/usePageRead';
import { onListReturn, onPageReturn } from '@hongyan/ui/onPageReturn';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import Pager from '@hongyan/ui/Pager.vue';

const route = useRoute(), router = useRouter();
const query = ref('');
const filter = computed(() => typeof route.query.q === 'string' ? route.query.q : '');
watch(() => route.fullPath, () => { query.value = filter.value; }, { immediate: true });
const pendingOnly = computed(() => route.query.owner_unavailable === 'true');
const owner = computed(() => typeof route.query.owner_account_id === 'string' ? route.query.owner_account_id : undefined);
const { data: result, error, refresh: load } = usePageRead(() => route.fullPath, async signal => {
  const { data } = await listManagedActivities({ query: {
    scope: 'all', projection: 'compact', q: filter.value, owner_account_id: owner.value, owner_unavailable: pendingOnly.value || undefined,
    page: pageNumber(route.query.page),
  }, signal, throwOnError: true });
  return data.data;
});
onPageOverflow(result, changePage);
onListReturn(result);
onPageReturn(() => { if (pendingOnly.value) void load(false); });
function search(pending = pendingOnly.value, clearOwner = false) {
  const target = { path: route.path, query: { q: query.value.trim() || undefined,
    owner_account_id: clearOwner ? undefined : owner.value, owner_unavailable: pending ? 'true' : undefined } };
  if (router.resolve(target).fullPath === route.fullPath) void load();
  else void router.replace(target);
}
function changePage(page: number) {
  void router.replace({ query: { ...route.query, page: page > 1 ? String(page) : undefined } });
}
</script>

<template>
  <header class="page-heading">
    <h1>活动团队</h1>
    <RouterLink class="button" :to="{ path: '/manage/teams/historical', query: route.query }">历史活动建档</RouterLink>
  </header>
  <form class="search" @submit.prevent="search()">
    <label>活动名称或编号<input v-model="query" type="search" :maxlength="searchLength" /></label>
    <button>查询活动</button>
    <label class="pending"><input type="checkbox" :checked="pendingOnly" @change="search(!pendingOnly)" />仅看待接管活动</label>
  </form>
  <div v-if="owner" class="page-actions">
    <span>仅看指定主负责人 · {{ result?.items[0]?.owner_display_name ?? owner.slice(0, 8) }}</span>
    <button type="button" @click="search(pendingOnly, true)">清除负责人筛选</button>
  </div>
  <p v-if="error" role="alert">{{ error }} <button @click="load()">重试</button></p>
  <p v-else-if="!result" role="status">正在读取活动…</p>
  <template v-else>
    <p v-if="!result.total">{{ pendingOnly ? '当前筛选范围内没有待接管活动' : '没有找到匹配的活动' }}</p>
    <ul class="activities entry-list">
      <li v-for="item in result.items" :key="item.id">
        <RouterLink :id="'team-' + item.id" :to="{ path: '/manage/teams/' + item.id, query: route.query }" :aria-label="item.title">
          <strong>{{ item.title }}</strong>
          <span class="owner">{{ item.activity_code }} · 主负责人 {{ item.owner_display_name }}</span>
          <span v-if="item.owner_unavailable" class="state-chip attention">待接管</span>
          <span class="row-end"><UiIcon name="ArrowRight" /></span>
        </RouterLink>
      </li>
    </ul>
    <Pager v-if="result.total > result.page_size" :page="result.page" :size="result.page_size" :total="result.total" @change="changePage" />
  </template>
</template>

<style scoped>
.search { display:flex; align-items:end; flex-wrap:wrap; gap:8px 12px; margin-bottom:16px; }
.search label:first-child { flex: 1 1 11rem; min-width: 0; max-width: 26rem; }
.search input[type=search] { width: 100%; }
label { display:grid; gap:6px; }
.pending { display:flex; align-items:center; min-height:44px; }
.activities { max-width:var(--reading-width); margin:0; padding:0; list-style:none; }
.activities > li > a { display:grid; grid-template-columns:minmax(0,1fr) auto auto; }
.activities .owner { grid-column:1; }
.activities .row-end { grid-column:3; grid-row:1 / span 2; }
.activities .state-chip { grid-column:2; grid-row:1 / span 2; }
@media(min-width:900px) {
  .activities > li > a { grid-template-columns:minmax(10em,1fr) auto auto auto; }
  .activities .owner { grid-column:2; }
  .activities .state-chip { grid-column:3; grid-row:1; }
  .activities .row-end { grid-column:4; grid-row:1; }
}
.owner { color:var(--muted); }
</style>
