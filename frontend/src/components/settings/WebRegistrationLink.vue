<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { useLocaleStore } from '@/stores/locale'
import { registrationWords, useRegistrationMode } from '@/platform/web/registration'
const locale = useLocaleStore()
const { mode } = useRegistrationMode()
</script>

<template>
  <RouterLink v-if="mode === 'open' || mode === 'approval'" class="signup-link" :to="{ name: 'web-register' }">
    {{ registrationWords(locale.language).title }}
  </RouterLink>
</template>

<style scoped>
.signup-link { display: grid; width: 100%; min-height: 2.85rem; place-items: center; border: 1px solid var(--nf-color-primary); border-radius: .65rem; color: var(--nf-color-primary); font-weight: 600; text-decoration: none; }
</style>
