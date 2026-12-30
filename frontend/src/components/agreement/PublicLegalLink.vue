<script setup lang="ts">
import { ref } from 'vue'
import { currentPlatform, openExternalUrl } from '@/platform/runtime'
import { useLocaleStore } from '@/stores/locale'
import { cloudLegalCopy } from './cloudLegalCopy'
import { publicLegalPath, publicLegalUrl } from './publicLegalUrl'

const locale = useLocaleStore()
const native = currentPlatform() !== 'web'
const failed = ref(false)

async function open(event: MouseEvent) {
  if (!native) return
  event.preventDefault()
  failed.value = false
  try { await openExternalUrl(publicLegalUrl) }
  catch { failed.value = true }
}
</script>

<template>
  <a :href="native ? publicLegalUrl : publicLegalPath" target="_blank" rel="noopener noreferrer" @click="open">
    {{ cloudLegalCopy[locale.language].link }}
    <span v-if="failed" role="alert">{{ cloudLegalCopy[locale.language].unavailable }} {{ publicLegalUrl }}</span>
  </a>
</template>

<style scoped>
a { color: var(--nf-color-primary); line-height: 1.45; font-size: .9rem; overflow-wrap: anywhere; }
span { display: block; user-select: text; }
</style>
