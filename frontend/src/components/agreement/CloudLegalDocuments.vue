<script setup lang="ts">
import { computed } from 'vue'
import type { LegalDocument } from '@/api/legalDocuments'
import { useLocaleStore } from '@/stores/locale'
import { cloudLegalCopy } from './cloudLegalCopy'

defineProps<{
  documents: readonly LegalDocument[]
  readonly?: boolean
  disabled?: boolean
  collapsed?: boolean
  publicLinks?: boolean
  agreementLabel?: string
}>()
const anchors = {
  privacy_policy: 'privacy', user_agreement: 'agreement',
  beta_terms: 'beta', personal_data_consent: 'consent',
}
const confirmed = defineModel<Record<string, boolean>>({ default: () => ({}) })
const locale = useLocaleStore()
const words = computed(() => cloudLegalCopy[locale.language])

function confirm(id: string, event: Event) {
  confirmed.value = { ...confirmed.value, [id]: (event.target as HTMLInputElement).checked }
}
</script>

<template>
  <div class="legal-documents">
    <article v-for="document in documents" :key="`${document.document_id}:${document.revision}:${document.language}`" class="legal-document">
      <a v-if="publicLinks" :href="`/legal/index.html#${anchors[document.document_type]}`"
        target="_blank" rel="noopener noreferrer" :lang="document.language.replace('_', '-')">{{ document.title }}</a>
      <details v-else :open="!collapsed">
        <summary :lang="document.language.replace('_', '-')">{{ document.title }}</summary>
        <p class="legal-document__meta">{{ words.revision }} · {{ document.revision }} · {{ words.documentLanguage }} · {{ document.language }}</p>
        <div class="legal-document__content" :lang="document.language.replace('_', '-')">{{ document.content }}</div>
      </details>
      <label v-if="document.mandatory && !readonly" class="legal-document__confirmation">
        <input type="checkbox" :checked="confirmed[document.document_id] === true" :disabled="disabled"
          @change="confirm(document.document_id, $event)" />
        {{ document.document_type === 'user_agreement' && agreementLabel ? agreementLabel : words[document.document_type] }}
      </label>
    </article>
  </div>
</template>

<style scoped>
.legal-documents { display: grid; min-width: 0; gap: 1rem; text-align: left; overflow-wrap: anywhere; }
.legal-document a, .legal-document summary { color: var(--nf-color-primary); cursor: pointer; font-size: .9rem; font-weight: 550; }
.legal-document__meta { color: var(--nf-color-text-muted); font-size: .8rem; line-height: 1.5; margin: .5rem 0; }
.legal-document__content { white-space: pre-wrap; font-size: .9rem; line-height: 1.55; }
.legal-document__confirmation { display: grid; grid-template-columns: auto 1fr; align-items: start; gap: .5rem; margin-top: .75rem; font-size: .9rem; line-height: 1.4; font-weight: 400; }
.legal-document__confirmation input { margin: .1rem 0 0; width: 1.1rem; height: 1.1rem; accent-color: var(--nf-color-primary); }
</style>
