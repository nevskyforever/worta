<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'
import { cloudLegalCopy } from './cloudLegalCopy'

const locale = useLocaleStore()
</script>

<template>
  <a href="/legal/index.html" target="_blank" rel="noopener noreferrer">{{ cloudLegalCopy[locale.language].link }}</a>
</template>

<style scoped>
a { color: var(--nf-color-primary); line-height: 1.45; font-size: .9rem; overflow-wrap: anywhere; }
</style>
