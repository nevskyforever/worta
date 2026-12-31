<script setup lang="ts">
import type { ConflictChoice } from '@/composables/useDocumentSync'
import { useLocaleStore } from '@/stores/locale'

const emit = defineEmits<{ resolve: [choice: ConflictChoice] }>()
const t = useLocaleStore().translate
</script>

<template>
  <details class="word-versions">
    <summary>{{ t('Word и worta содержат разные версии. Обе сохранены отдельно.') }}</summary>
    <div>
      <button type="button" class="nf-button nf-button--secondary" @click="emit('resolve', 'nfprogress')">{{ t('Оставить worta') }}</button>
      <button type="button" class="nf-button nf-button--secondary" @click="emit('resolve', 'word')">{{ t('Принять Word') }}</button>
      <button type="button" class="nf-button nf-button--secondary" @click="emit('resolve', 'both')">{{ t('Сохранить обе') }}</button>
    </div>
  </details>
</template>

<style scoped>
.word-versions { padding: .5rem 1rem; color: var(--nf-color-text-muted); }
.word-versions div { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .5rem; }
</style>
