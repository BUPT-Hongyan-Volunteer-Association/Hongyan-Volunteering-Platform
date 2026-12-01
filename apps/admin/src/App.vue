<script setup lang="ts">
import AccountGate from '@hongyan/ui/AccountGate.vue';
</script>
<template>
  <AccountGate admin v-slot="{ profile, busy, logout }">
    <RouterView :profile="profile" :busy="busy" @logout="logout" />
  </AccountGate>
</template>
