<script setup lang="ts">
import { maxLength } from '@hongyan/contracts/fields';
import { ref, watch } from 'vue';
import { ApiError, createCommand, createHistoricalActivity, findHistoricalActivityOwner, type Activity } from '@hongyan/contracts';
import { beijingISO } from '@hongyan/ui/activityDisplay';
import { message, usePageRead } from '@hongyan/ui/usePageRead';

const title = ref(''), location = ref(''), source = ref(''), start = ref(''), end = ref(''), username = ref('');
const feedback = ref(''), saving = ref(false);
const created = ref<Activity>();
const command = createCommand();
const { data: owner, loading: looking, error: lookupError, clear, refresh } = usePageRead(null, async signal => {
  const { data } = await findHistoricalActivityOwner({ query: { username: username.value.trim() }, signal, throwOnError: true });
  return data.data.items[0] ?? null;
});
watch(username, () => { clear(); lookupError.value = ''; }, { flush: 'sync' });
function lookup() {
  if (saving.value || !username.value.trim()) return;
  feedback.value = '';
  void refresh();
}
async function submit() {
  if (!owner.value || saving.value || created.value) return;
  const body = { title: title.value.trim(), starts_at: beijingISO(start.value), ends_at: beijingISO(end.value),
    location: location.value.trim(), source_description: source.value.trim(), owner_account_id: owner.value.account_id };
  saving.value = true;
  feedback.value = '';
  try {
    const { data } = await createHistoricalActivity({ body, headers: command.headers('create_historical_activity', '', body), throwOnError: true });
    command.confirmed();
    created.value = data.data;
  } catch (error) {
    feedback.value = error instanceof ApiError && error.body?.details?.length
      ? error.body.details.map(item => item.message).join('，') : message(error);
    if (error instanceof ApiError && error.body?.details?.some(item => item.field === 'owner_account_id')) clear();
  } finally { saving.value = false; }
}
</script>
<template>
  <section class="reading-area">
    <RouterLink class="back-link" :to="{ path: '/manage/teams', query: $route.query }">返回活动团队</RouterLink>
    <h1>历史活动建档</h1>
    <template v-if="created">
      <p class="notice" role="status">已为「{{ created.title }}」建立历史档案，活动编号 {{ created.activity_code }}</p>
      <RouterLink class="button" :to="{ path: '/manage/teams/' + created.id, query: $route.query }">查看活动档案</RouterLink>
    </template>
    <template v-else>
      <p>填写实际服务时间和档案来源。建档后，主负责人可在「我的管理活动」中按该档案导入时长。</p>
      <form class="archive-form" @submit.prevent="submit">
        <fieldset :disabled="saving">
          <label>活动名称<input v-model="title" required :maxlength="maxLength.historical_activity_input.title"></label>
          <div class="times">
            <label>实际开始（北京时间）<input v-model="start" type="datetime-local" required></label>
            <label>实际结束（北京时间）<input v-model="end" type="datetime-local" required></label>
          </div>
          <label>活动地点<input v-model="location" required :maxlength="maxLength.historical_activity_input.location"></label>
          <label>来源说明<textarea v-model="source" rows="3" required :maxlength="maxLength.historical_activity_input.source_description"></textarea></label>
          <div class="page-actions owner">
            <label>主负责人登录账号<input v-model="username" :maxlength="maxLength.staff_account_input.username" autocomplete="off" @keydown.enter.prevent="lookup"></label>
            <button type="button" :disabled="looking || !username.trim()" @click="lookup">{{ looking ? '正在核对…' : '核对主负责人' }}</button>
          </div>
          <p v-if="owner" role="status">已核对主负责人　<strong>{{ owner.display_name }}</strong> · {{ owner.student_no || username }}</p>
          <p v-else-if="owner === null" role="status">没有找到当前有效的负责人，请核对登录账号</p>
          <p v-if="lookupError" role="alert">{{ lookupError }}</p>
        </fieldset>
        <p v-if="feedback" role="alert">{{ feedback }}</p>
        <button class="primary" :disabled="saving || !owner || !title.trim() || !source.trim() || !location.trim() || !start || !end">{{ saving ? '正在建档…' : '建立历史档案' }}</button>
      </form>
    </template>
  </section>
</template>
<style scoped>
.archive-form { max-width: 40rem; }
fieldset { display: grid; gap: 14px; margin: 0 0 16px; padding: 0; border: 0; min-width: 0; }
label { display: grid; gap: 5px; min-width: 0; }
.times { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(15rem, 100%), 1fr)); gap: 12px; }
.owner { align-items: end; }
fieldset p { margin: 0; }
</style>
