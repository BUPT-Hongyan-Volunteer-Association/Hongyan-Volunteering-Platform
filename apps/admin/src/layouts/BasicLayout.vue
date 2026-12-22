<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import type { Profile } from '@hongyan/contracts';
import BrandName from '@hongyan/ui/BrandName.vue';
import UiIcon from '@hongyan/ui/UiIcon.vue';
import AccountIdentity from '@hongyan/ui/AccountIdentity.vue';
import TaskInbox from '../TaskInbox.vue';
import { navigation, groups } from '../navigation';
import VbenLayout from './vben/VbenLayout.vue';

const props = defineProps<{ profile: Profile; busy: boolean }>();
defineEmits<{ logout: [] }>();
const route = useRoute();
const entry = computed(() => navigation[route.meta.section as keyof typeof navigation]);
const inbox = ref<InstanceType<typeof TaskInbox>>();
const pageProps = computed(() => {
  if (route.meta.profile) return { profile: props.profile };
  if (entry.value === navigation.incidents) return { onReviewed: () => inbox.value?.refresh(false) };
  // RouterView 切换页面时会比较前后两组属性，无额外参数的页面也要传对象。
  return {};
});
const queue = computed(() => {
  const item = entry.value;
  if (item === navigation.inbox) return navigation.reviews.to;
  if (!('count' in item) || Object.values(route.params).some(Boolean)) return;
  if ('detailQuery' in item && route.query[item.detailQuery]) return;
  return item.to;
});
const crumb = computed(() => route.meta.title ?? entry.value?.label);
</script>
<template>
  <VbenLayout>
    <template #logo><BrandName area="审核后台" /></template>
    <template #menu>
      <div class="nav-group" v-for="group in groups" :key="group.label" role="group" :aria-label="group.label">
        <span class="group-name">{{ group.label }}</span>
        <RouterLink
          v-for="item in group.items"
          :key="item.to"
          :to="item.to"
          :class="{ current: entry === item }"
          :aria-current="entry === item ? 'page' : undefined"
          ><UiIcon :name="item.icon" />{{ item.label }}</RouterLink
        >
      </div>
    </template>
    <template #header>
      <div class="crumbs">
        <span>审核后台</span><UiIcon name="ArrowRight" /><strong>{{ crumb }}</strong>
      </div>
      <AccountIdentity :name="profile.display_name" :busy="busy" @logout="$emit('logout')" />
    </template>
    <template #content>
      <TaskInbox v-if="queue" ref="inbox" :current="queue" />
      <RouterView v-bind="pageProps" />
    </template>
  </VbenLayout>
</template>
<style scoped>
.nav-group {
  display: grid;
  gap: 2px;
}
.group-name {
  padding: 4px 14px;
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.nav-group + .nav-group {
  padding-top: 10px;
  margin-top: 8px;
  border-top: 1px solid var(--line);
}
@media (max-width: 700px) {
  .nav-group {
    display: contents;
  }
  .group-name {
    grid-column: 1 / -1;
    padding: 6px 4px 0;
  }
}
</style>
