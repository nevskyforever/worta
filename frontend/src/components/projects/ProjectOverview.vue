<script setup lang="ts">
import { computed } from 'vue'
import { remainingToGoal } from '@/core/projects/calculations'
import PhoneProjectActions from './PhoneProjectActions.vue'
import { IonIcon } from '@ionic/vue'
import { calendarClearOutline, createOutline, documentTextOutline, layersOutline } from 'ionicons/icons'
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
  activityThreshold?: number
  displayedStreakScope?: 'project' | 'stage'
  cloud?: boolean
  phone?: boolean
  textDisabled?: boolean
  unknownTotal?: boolean
}>()
const emit = defineEmits<{ open: [resource: 'texts' | 'notes' | 'maps', stage?: string] }>()
const remaining = computed(() => remainingToGoal(props.detailEntity))
const remainingToday = computed(() => props.detailEntity.today_goal === null || props.unknownTotal
  ? null : Math.max(0, props.detailEntity.today_goal - props.detailEntity.total))
const locale = useLocaleStore()
const t = locale.translate
const presentation = useProjectPresentation(() => props.detailEntity)
</script>

<template>
  <header class="detail-header" :class="{ compact: phone, tablet: cloud && !phone }">
    <div>
      <p class="detail-status">{{ presentation.statusLabel }}</p>
      <p v-if="detailEntity.id !== project.id" class="detail-parent">{{ project.name }}</p>
      <h1>{{ detailEntity.name }}</h1>
    </div>
    <ProgressRing v-if="!phone && !unknownTotal"
      size="large"
      :value="isSharedProject && detailEntity.infinite ? 100 : presentation.progress"
      :infinite="detailEntity.infinite"
      :full="isSharedProject && detailEntity.infinite"
      :label="`${t('Прогресс')}: ${isSharedProject && detailEntity.infinite ? '100%' : presentation.progressLabel}`"
    />
  </header>

  <slot v-if="!phone" />
  <section class="progress-hero" :class="{ compact: phone, tablet: cloud && !phone }" :aria-label="t('Прогресс проекта')">
    <div><span>{{ t('Написано') }}</span><strong><template v-if="unknownTotal">—</template><template v-else><AnimatedNumber :data-testid="cloud ? 'cloud-progress-total' : undefined" :value="detailEntity.total" :digits="detailEntity.unit === 'symbols' ? 0 : 2" /><br v-if="phone" /> {{ locale.formatUnit(detailEntity.unit, detailEntity.total) }}</template></strong></div>
    <div><span>{{ t('Цель') }}</span><strong>{{ presentation.goalLabel }}<template v-if="!detailEntity.infinite && detailEntity.goal !== null"><br v-if="phone" /><template v-else>&nbsp;</template>{{ locale.formatUnit(detailEntity.unit, detailEntity.goal) }}</template></strong></div>
    <template v-if="phone && !unknownTotal && remaining !== null">
      <div class="meter">
        <ProgressBar :value="presentation.progress" :label="t('Прогресс')" />
        <b>{{ presentation.progressLabel }}</b>
      </div>
      <small>{{ t('Осталось') }} {{ locale.formatNumber(remaining, detailEntity.unit === 'symbols' ? 0 : 2) }} {{ locale.formatUnit(detailEntity.unit, remaining) }}</small>
    </template>
    <ProgressBar
      v-if="!phone && !detailEntity.infinite && !unknownTotal"
      :value="presentation.progress"
      :label="`${t('Прогресс')}: ${presentation.progressLabel}`"
    />
    <PhoneProjectActions v-if="phone" :stages="project.id === detailEntity.id ? project.stages : []"
      :text-disabled="!!textDisabled" @open="(resource, stage) => emit('open', resource, stage)"><slot /></PhoneProjectActions>
  </section>

  <section class="detail-facts" :class="{ compact: phone, tablet: cloud && !phone }" :aria-label="t('Сведения о проекте')">
    <div class="fact-card"><IonIcon :icon="calendarClearOutline" aria-hidden="true" /><span>{{ t('Срок') }}</span><strong>{{ locale.formatDate(detailEntity.deadline) }}</strong></div>
    <div class="fact-card"><IonIcon :icon="documentTextOutline" aria-hidden="true" /><span>{{ t('Записей прогресса') }}</span><strong>{{ unknownTotal ? '—' : locale.formatNumber(detailEntity.progress_entries.length, 0) }}</strong></div>
    <div v-if="detailEntity.today_goal !== null" class="fact-card">
      <IonIcon :icon="layersOutline" aria-hidden="true" /><span>{{ t('Цель на сегодня') }}</span>
      <strong>{{ locale.formatNumber(detailEntity.today_goal, project.unit === 'symbols' ? 0 : 2) }} {{ locale.formatUnit(detailEntity.unit, detailEntity.today_goal) }}</strong>
      <small v-if="remainingToday !== null">
        <template v-if="remainingToday > 0">{{ t('Осталось') }} {{ locale.formatNumber(remainingToday, detailEntity.unit === 'symbols' ? 0 : 2) }} {{ locale.formatUnit(detailEntity.unit, remainingToday) }}</template>
        <template v-else>{{ t('Цель выполнена') }}</template>
      </small>
    </div>
    <div v-if="displayedStreakEntity && activityThreshold !== undefined" class="fact-card activity-today">
      <IonIcon :icon="createOutline" aria-hidden="true" />
      <span>{{ t('Активность сегодня') }}</span>
      <strong>
        {{ displayedStreakEntity.activity_today === undefined ? '—' : locale.formatNumber(displayedStreakEntity.activity_today, 0) }}
        / {{ locale.formatNumber(activityThreshold, 0) }} {{ locale.formatUnit('symbols', activityThreshold) }}
      </strong>
      <small v-if="displayedStreakEntity.id !== detailEntity.id">{{ displayedStreakEntity.name }}</small>
    </div>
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
.fact-card small { grid-column: 2; overflow-wrap: anywhere; color: var(--nf-color-text-muted); }
.fact-card span { color: var(--nf-color-text-muted); font-size: 0.75rem; }
.fact-card strong { overflow: hidden; color: var(--nf-color-text); font-size: 0.92rem; text-overflow: ellipsis; white-space: nowrap; }
.activity-today strong { white-space: normal; overflow-wrap: anywhere; }
.detail-streak { width: 100%; border-radius: var(--nf-radius-md); }

@media (max-width: 42rem) {
  .detail-header:not(.tablet, .compact) { display: grid; }
  .progress-hero:not(.tablet, .compact) { grid-template-columns: minmax(0, 1fr); gap: var(--nf-space-3); }
  .detail-header :deep(.progress-ring) { justify-self: start; }
  .detail-facts:not(.tablet, .compact) { grid-template-columns: 1fr; }
}
.detail-header.compact { padding-right: 3rem; }
.compact .detail-status { margin-bottom: .4rem; }
.progress-hero.compact { grid-template-columns: repeat(2, minmax(0, 1fr)); margin-top: .8rem; gap: .65rem; padding: .9rem; }
.progress-hero.compact > div:nth-child(2) { border-left: 1px solid var(--nf-color-border); padding-left: .75rem; }
.progress-hero.compact strong { font-size: .86rem; font-weight: 400; overflow-wrap: anywhere; }
.progress-hero.compact strong::first-line { font-size: 1.22rem; font-weight: 750; }
.progress-hero .meter { display: flex; grid-column: 1 / -1; align-items: center; gap: .7rem; color: var(--nf-color-primary); }
.meter :deep(.progress-bar) { flex: 1; }
.progress-hero small { grid-column: 1 / -1; color: var(--nf-color-text-muted); }
.detail-facts.compact { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; }
.compact .fact-card { display: flex; flex-direction: column; padding: .6rem; }
.compact .fact-card ion-icon { display: none; }
.compact .detail-streak { grid-column: 1 / -1; }
</style>
