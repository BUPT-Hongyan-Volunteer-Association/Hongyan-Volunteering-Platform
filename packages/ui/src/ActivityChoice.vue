<script setup lang="ts">
import { publicActivityStatuses } from '@hongyan/contracts/activity';
import { statusLabels } from './activityDisplay';
import { searchLength } from '@hongyan/contracts/fields';
import { computed, ref, shallowRef, watch } from 'vue';
import { listMyAppealActivities, listManagedActivities } from '@hongyan/contracts';
import Pager from './Pager.vue';
import { listSize, usePageRead } from './usePageRead';

const props = defineProps<{ label: string; scope: 'appeal' | 'managed' | 'all'; disabled?: boolean; initialLabel?: string }>();
const emit = defineEmits<{ denied: [] }>();
const selected = defineModel<string>({ required: true });
type Status = typeof publicActivityStatuses[number] | 'archived';
const query = ref(''), filter = ref({ term: '', page: 1, status: 'published' as Status });
const saved = shallowRef<{ id: string; text: string }>();
const { data, loading, error, refresh } = usePageRead(
  () => [props.scope, filter.value], async (signal) => {
    const options = { signal, throwOnError: true as const };
    const { term, page, status } = filter.value;
    const query = { q: term || undefined, page, page_size: listSize.queue };
    const response = props.scope === 'appeal'
      ? await listMyAppealActivities({ ...options, query: { ...query, status } })
      : await listManagedActivities({ ...options, query: { ...query, scope: props.scope, revision_scope: 'published', projection: 'compact' } });
    return response.data.data;
  }, () => emit('denied'),
);
const options = computed(() => (data.value?.items ?? []).map(item => ({
  id: item.id, text: item.title + ' · ' + item.activity_code,
})));
const current = computed(() => options.value.find(item => item.id === selected.value));
// 翻页只记住已选项，避免把所有搜索过的活动留在表单里。
watch(current, item => { if (item) saved.value = item; });
function search() {
  const term = query.value.trim();
  if (filter.value.page !== 1 || filter.value.term !== term) filter.value = { ...filter.value, page: 1, term };
}
</script>
<template>
  <div class="activity-choice">
    <div class="choice-search">
      <input type="search" :maxlength="searchLength" :aria-label="'搜索' + label" v-model="query" placeholder="输入活动名称或编号" :disabled="disabled"
        @keydown.enter.prevent="search" />
      <button type="button" :disabled="disabled" @click="search">搜索{{ label }}</button>
      <label v-if="scope === 'appeal'">活动状态
        <select :value="filter.status" aria-label="活动状态" :disabled="disabled"
          @change="filter = { ...filter, status: ($event.target as HTMLSelectElement).value as Status, page: 1 }">
          <option v-for="key in publicActivityStatuses" :key="key" :value="key">{{ statusLabels[key] }}</option>
          <option value="archived">历史档案</option>
        </select>
      </label>
    </div>
    <label>{{ label }}
      <select v-model="selected" :aria-label="label" :disabled="disabled">
        <option value="">选择{{ label }}</option>
        <option v-if="selected && !current" :value="selected">{{ saved?.id === selected ? saved.text : initialLabel || '已选活动' }}</option>
        <option v-for="item in options" :key="item.id" :value="item.id">{{ item.text }}</option>
      </select>
    </label>
    <p v-if="error" role="alert">{{ error }} <button type="button" @click="refresh()">重读活动</button></p>
    <p v-else-if="loading" role="status">正在读取活动…</p>
    <p v-else-if="!options.length">没有匹配的获批活动</p>
    <Pager v-if="data && data.total > data.page_size" :page="filter.page" :size="data.page_size" :total="data.total" @change="filter = { ...filter, page: $event }" />
  </div>
</template>
<style scoped>
.activity-choice { display: grid; min-width: 0; gap: 8px; }
.choice-search { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.activity-choice > label { display: grid; gap: 4px; }
.activity-choice input, .activity-choice select { max-width: 100%; min-width: 0; }
.activity-choice p { margin: 0; }
</style>
