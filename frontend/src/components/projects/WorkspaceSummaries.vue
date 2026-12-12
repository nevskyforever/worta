<script setup lang="ts">
import StreakBadge from './StreakBadge.vue'
import { useLocaleStore } from '@/stores/locale'
import type { GlobalStreakSummary } from '@/types/api'

defineProps<{ symbols?: number; globalStreak?: GlobalStreakSummary | null }>()
const locale = useLocaleStore()
const t = locale.translate
</script>

<template>
  <div
    v-if="symbols != null || globalStreak?.enabled"
    class="workspace-summaries"
  >
    <section v-if="symbols != null" class="workspace-summary workspace-summary--today" role="status">
      <div>
        <p>{{ t('Текущий писательский день') }}</p>
        <h2>{{ t('Написано сегодня') }}</h2>
      </div>
      <strong>{{ locale.formatNumber(symbols, 0) }} {{ locale.formatUnit('symbols', symbols) }}</strong>
    </section>

    <section v-if="globalStreak?.enabled" class="workspace-summary workspace-summary--streak">
      <div>
        <p>{{ t('Ритм всех проектов') }}</p>
        <h2>{{ t('Глобальный стрик') }}</h2>
      </div>
      <StreakBadge
        :length="globalStreak.length"
        :max-length="globalStreak.max_length"
        :status="globalStreak.status"
        scope="global"
        show-max
      />
    </section>
  </div>
</template>

<style scoped>
.workspace-summaries {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nf-space-3);
  margin-top: var(--nf-space-5);
}

.workspace-summary {
  display: flex;
  min-width: 0;
  gap: var(--nf-space-3);
  align-items: center;
  justify-content: space-between;
  padding: var(--nf-space-3) var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-left: 0.25rem solid var(--nf-color-accent);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
}

.workspace-summary--today {
  border-left-color: var(--nf-color-success);
}

.workspace-summary p,
.workspace-summary h2,
.workspace-summary strong {
  margin: 0;
}

.workspace-summary p {
  color: var(--nf-color-text-muted);
  font-size: 0.72rem;
  font-weight: 700;
}

.workspace-summary h2 {
  margin-top: var(--nf-space-1);
  font-family: var(--nf-font-serif);
  font-size: 1.08rem;
}

.workspace-summary--today strong {
  min-width: max-content;
  color: var(--nf-color-success);
  font-size: clamp(1.05rem, 1.8vw, 1.32rem);
  text-align: right;
}

.workspace-summary--streak :deep(.streak-badge) {
  flex: 0 1 auto;
}

@media (max-width: 48rem) {
  .workspace-summaries {
    grid-template-columns: 1fr;
  }

  .workspace-summary {
    align-items: flex-start;
  }

  .workspace-summary--today strong {
    text-align: left;
  }
}
</style>
