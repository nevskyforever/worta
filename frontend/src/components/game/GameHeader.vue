<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'

defineProps<{ headingId?: string }>()
const t = useLocaleStore().translate
</script>
<template>
  <header class="page-header">
    <div>
      <p class="page-eyebrow">{{ t('Творческая мотивация') }}</p>
      <h1 :id="headingId">{{ t('Игровой режим') }}</h1>
      <p class="page-introduction">
        {{ t('Развивайте писательский ритм, а все награды доверяйте правилам nfprogress.').replace(/nfprogress/gi, 'worta') }}
      </p>
    </div>
  </header>
</template>
<style scoped>
.page-header {
  display: flex;
  gap: var(--nf-space-5);
  align-items: flex-end;
  justify-content: space-between;
}

.page-eyebrow {
  margin: 0 0 var(--nf-space-2);
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.page-header h1 {
  margin: 0;
  color: var(--nf-color-text);
  font-family: var(--nf-font-serif);
  font-size: clamp(1.8rem, 3.5vw, 2.75rem);
  font-weight: 650;
  letter-spacing: -0.04em;
}

.page-introduction {
  max-width: 47rem;
  margin: var(--nf-space-3) 0 0;
  color: var(--nf-color-text-muted);
  font-size: clamp(1rem, 2vw, 1.1rem);
  line-height: 1.6;
}

@media (max-width: 44rem) {
  .page-header {
    align-items: stretch;
    flex-direction: column;
  }

  .page-header .nf-button {
    width: 100%;
  }
}
</style>
