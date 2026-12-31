<script setup lang="ts">
import { computed } from 'vue'
import type { LegalDocument } from '@/api/legalDocuments'
import { useLocaleStore } from '@/stores/locale'
import { cloudLegalCopy } from './cloudLegalCopy'

defineProps<{ document: LegalDocument }>()
const locale = useLocaleStore()
const words = computed(() => cloudLegalCopy[locale.language])
</script>

<template>
  <p class="legal-document__meta">{{ words.revision }} · {{ document.revision }} · {{ words.documentLanguage }} · {{ document.language }}</p>
  <div class="legal-document__content" :lang="document.language.replace('_', '-')">{{ document.content }}</div>
</template>

<style scoped>
.legal-document__meta { color: var(--nf-color-text-muted); font-size: .8rem; line-height: 1.5; margin: .5rem 0; }
.legal-document__content { white-space: pre-wrap; font-size: .9rem; line-height: 1.55; }
</style>
