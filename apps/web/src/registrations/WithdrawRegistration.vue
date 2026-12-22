<script setup lang="ts">
import { computed, ref } from 'vue';
import { ApiError, createCommand, withdrawRegistration, type Registration } from '@hongyan/contracts';
import ConfirmAction from '@hongyan/ui/ConfirmAction.vue';
import { message, noAccess } from '@hongyan/ui/usePageRead';

const props = defineProps<{ registration: Registration; paused: boolean }>();
const emit = defineEmits<{ denied: []; changed: [message: string] }>();
const dialog = ref<InstanceType<typeof ConfirmAction>>();
const busy = ref(false), error = ref('');
const command = createCommand();
const description = computed(() => {
  const r = props.registration;
  const target = [r.activity_title || '本活动', r.item_label].filter(Boolean).join(' · ');
  const effect = r.status === 'waitlisted' ? '你将退出该项报名的候补队列。' : '负责人将不再审核此次报名。';
  const next = r.reapplication_used ? '你已使用唯一一次重新报名机会，本次撤回后无法再报该项。'
    : '报名开放期间，该报名项最多可重新报名一次。';
  return `确定撤回「${target}」的报名？${effect}${next}`;
});
async function confirm() {
  const r = props.registration;
  if (!r.can_withdraw || props.paused || busy.value) return;
  busy.value = true;
  error.value = '';
  const body = { expected_version: r.version };
  try {
    await withdrawRegistration({ path: { id: r.id }, body,
      headers: command.headers('withdrawRegistration', r.id, body), throwOnError: true });
    command.confirmed();
    dialog.value?.close();
    emit('changed', '已撤回报名');
  } catch (cause) {
    if (noAccess(cause)) return emit('denied');
    if (cause instanceof ApiError && cause.status === 409) {
      dialog.value?.close();
      emit('changed', message(cause));
    } else error.value = message(cause);
  } finally { busy.value = false; }
}
</script>
<template>
  <button class="compact" :disabled="paused || busy" @click="error = ''; dialog?.showModal()">撤回报名</button>
  <ConfirmAction ref="dialog" title="撤回报名" :description="description" confirm-label="确认撤回"
    :busy="busy" :disabled="paused" :error="error" @confirm="confirm" />
</template>
