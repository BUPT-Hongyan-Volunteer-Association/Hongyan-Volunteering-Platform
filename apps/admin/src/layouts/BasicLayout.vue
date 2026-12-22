<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import type { Profile } from '@hongyan/contracts';
import BrandName from '@hongyan/ui/BrandName.vue';
import UiIcon, { type IconName } from '@hongyan/ui/UiIcon.vue';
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
});
const queue = computed(() => {
  if (entry.value === navigation.inbox) return navigation.reviews.to;
  if (route.query.new || route.query.incident_id || route.params.item || route.params.id) return;
  if ('count' in entry.value) return entry.value.to;
});
const crumb = computed(() => route.meta.title ?? entry.value?.label);
const current = (to: string) => entry.value?.to === to;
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
          :class="{ current: current(item.to) }"
          :aria-current="current(item.to) ? 'page' : undefined"
          ><UiIcon :name="item.icon as IconName" />{{ item.label }}</RouterLink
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
