<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'

defineProps<{ headingId?: string }>()
const t = useLocaleStore().translate
</script>
<template>
  <header class="page-header">
    <h1 :id="headingId">{{ t('Игровой режим') }}</h1>
  </header>
</template>
<style scoped>
.page-header {
  margin-bottom: var(--nf-space-3);
}

.page-header h1 {
  margin: 0;
  color: var(--nf-color-text);
  font-family: var(--nf-font-serif);
  font-size: clamp(1.8rem, 3.5vw, 2.75rem);
  font-weight: 650;
  letter-spacing: -0.04em;
}
</style>
