<script setup lang="ts">
import { currentPlatform } from '@/platform/runtime'
import { useLocaleStore } from '@/stores/locale'
import { cloudLegalCopy } from './cloudLegalCopy'

const locale = useLocaleStore()
</script>

<template>
  <a v-if="currentPlatform() === 'web'" href="/legal/index.html" target="_blank"
    rel="noopener noreferrer" referrerpolicy="no-referrer">{{ cloudLegalCopy[locale.language].link }}</a>
</template>

<style scoped>
a { display: block; color: var(--nf-color-primary); line-height: 1.45; font-size: .9rem; overflow-wrap: anywhere; }
</style>
