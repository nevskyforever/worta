<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { calendarClearOutline, documentTextOutline, layersOutline } from 'ionicons/icons'
import type { Project } from '@/types/api'
import { useLocaleStore } from '@/stores/locale'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import ProgressBar from '@/components/ui/ProgressBar.vue'
import AnimatedNumber from '@/components/ui/AnimatedNumber.vue'
import ProgressRing from '@/components/ui/ProgressRing.vue'
import { useProjectPresentation } from '@/composables/useProjectPresentation'

const props = defineProps<{
  project: Project
  detailEntity: Project
  isSharedProject: boolean
  displayedStreakEntity?: Project | null
  displayedStreakScope?: 'project' | 'stage'
  cloud?: boolean
  unknownTotal?: boolean
}>()
const locale = useLocaleStore()
const t = locale.translate
const presentation = useProjectPresentation(() => props.detailEntity)
</script>

<template>
  <header class="detail-header">
    <div>
      <p class="detail-status">{{ presentation.statusLabel }}</p>
      <p v-if="detailEntity.id !== project.id" class="detail-parent">{{ project.name }}</p>
      <h1>{{ detailEntity.name }}</h1>
    </div>
    <ProgressRing v-if="!unknownTotal"
      size="large"
      :value="isSharedProject && detailEntity.infinite ? 100 : presentation.progress"
      :infinite="detailEntity.infinite"
      :full="isSharedProject && detailEntity.infinite"
      :label="`${t('Прогресс')}: ${isSharedProject && detailEntity.infinite ? '100%' : presentation.progressLabel}`"
    />
  </header>

  <slot />
  <section class="progress-hero" :aria-label="t('Прогресс проекта')">
    <div><span>{{ t('Написано') }}</span><strong><template v-if="unknownTotal">—</template><template v-else><b v-if="cloud" data-testid="cloud-progress-total">{{ locale.formatNumber(detailEntity.total, detailEntity.unit === 'symbols' ? 0 : 2) }}</b><AnimatedNumber v-else :value="detailEntity.total" :digits="detailEntity.unit === 'symbols' ? 0 : 2" /> {{ locale.formatUnit(detailEntity.unit, detailEntity.total) }}</template></strong></div>
    <div><span>{{ t('Цель') }}</span><strong>{{ presentation.goalLabel }}<template v-if="!detailEntity.infinite && detailEntity.goal !== null">&nbsp;{{ locale.formatUnit(detailEntity.unit, detailEntity.goal) }}</template></strong></div>
    <ProgressBar
      v-if="!detailEntity.infinite && !unknownTotal"
      :value="presentation.progress"
      :label="`${t('Прогресс')}: ${presentation.progressLabel}`"
    />
  </section>

  <section class="detail-facts" :aria-label="t('Сведения о проекте')">
    <div class="fact-card"><IonIcon :icon="calendarClearOutline" aria-hidden="true" /><span>{{ t('Срок') }}</span><strong>{{ locale.formatDate(detailEntity.deadline) }}</strong></div>
    <div class="fact-card"><IonIcon :icon="documentTextOutline" aria-hidden="true" /><span>{{ t('Записей прогресса') }}</span><strong>{{ unknownTotal ? '—' : locale.formatNumber(detailEntity.progress_entries.length, 0) }}</strong></div>
    <div v-if="detailEntity.today_goal !== null" class="fact-card"><IonIcon :icon="layersOutline" aria-hidden="true" /><span>{{ t('Цель на сегодня') }}</span><strong>{{ locale.formatNumber(detailEntity.today_goal, project.unit === 'symbols' ? 0 : 2) }} {{ locale.formatUnit(detailEntity.unit, detailEntity.today_goal) }}</strong></div>
    <StreakBadge
      v-if="displayedStreakEntity"
      class="detail-streak detail-streak--entity"
      :length="displayedStreakEntity.streak_length"
      :max-length="displayedStreakEntity.max_streak"
      :status="displayedStreakEntity.streak_status"
      :scope="displayedStreakScope"
      show-max
    />
  </section>
</template>

<style scoped>
.detail-header { display: flex; gap: var(--nf-space-5); align-items: flex-start; justify-content: space-between; }
.detail-status { display: inline-flex; margin: 0 0 var(--nf-space-3); padding: 0.35rem 0.7rem; border-radius: var(--nf-radius-pill); background: var(--nf-color-primary-soft); color: var(--nf-color-primary); font-size: 0.75rem; font-weight: 800; }
.detail-parent { margin: 0 0 var(--nf-space-2); color: var(--nf-color-text-muted); font-size: 0.85rem; font-weight: 700; }
.detail-header h1 { max-width: 50rem; margin: 0; overflow-wrap: anywhere; color: var(--nf-color-text); font-family: var(--nf-font-serif); font-size: clamp(1.8rem, 3.5vw, 2.75rem); letter-spacing: -0.025em; line-height: 1.15; }
.progress-hero { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--nf-space-5); margin-top: var(--nf-space-5); padding: var(--nf-space-5); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-lg); background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); }
.progress-hero > div { display: grid; gap: var(--nf-space-1); }
.progress-hero > div > span { color: var(--nf-color-text-muted); font-size: 0.78rem; font-weight: 700; text-transform: uppercase; }
.progress-hero strong { color: var(--nf-color-text); font-size: clamp(1.1rem, 2.5vw, 1.35rem); }
.progress-hero :deep(.progress-bar) { grid-column: 1 / -1; width: 100%; }
.detail-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--nf-space-3); margin-top: var(--nf-space-4); }
.fact-card { display: grid; grid-template-columns: auto 1fr; gap: var(--nf-space-1) var(--nf-space-3); padding: var(--nf-space-4); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); background: var(--nf-color-surface); }
.fact-card ion-icon { grid-row: 1 / 3; align-self: center; color: var(--nf-color-accent); font-size: 1.35rem; }
.fact-card span { color: var(--nf-color-text-muted); font-size: 0.75rem; }
.fact-card strong { overflow: hidden; color: var(--nf-color-text); font-size: 0.92rem; text-overflow: ellipsis; white-space: nowrap; }
.detail-streak { width: 100%; border-radius: var(--nf-radius-md); }

@media (max-width: 42rem) {
  .detail-header { display: grid; }
  .progress-hero { grid-template-columns: minmax(0, 1fr); gap: var(--nf-space-3); }
  .detail-header :deep(.progress-ring) { justify-self: start; }
  .detail-facts { grid-template-columns: 1fr; }
}
</style>
