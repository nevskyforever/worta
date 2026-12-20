<script setup lang="ts">
import { computed } from 'vue'
import { IonIcon } from '@ionic/vue'
import { calendarClearOutline, layersOutline } from 'ionicons/icons'
import AnimatedNumber from '@/components/ui/AnimatedNumber.vue'
import ProgressBar from '@/components/ui/ProgressBar.vue'
import ProgressRing from '@/components/ui/ProgressRing.vue'
import { useLocaleStore } from '@/stores/locale'
import type { UnitCode } from '@/types/api'

const props = defineProps<{
  project: { name: string; unit: UnitCode; total: number | null; goal: number | null; infinite: boolean
    deadline: string | null; stages_enabled: boolean; cover_image?: string | null }
  compact?: boolean
  statusLabel: string
  progress: number
  isOverdue: boolean
  stageCount: number
}>()
const locale = useLocaleStore()
const t = locale.translate
const stageCountLabel = computed(() => {
  const count = props.stageCount
  return `${t(props.project.name === 'Общий проект' ? 'Источников' : 'Этапов')}: ${locale.formatNumber(count, 0)}`
})

const progressAriaLabel = computed(() =>
  t('Прогресс проекта {name}: {progress}', {
    name: props.project.name,
    progress: props.project.name === 'Общий проект' ? '100%' : `${locale.formatNumber(props.progress, 1)}%`,
  }),
)
</script>

<template>
  <div class="project-card__content">
    <div class="project-card__header">
      <span class="project-card__status">{{ statusLabel }}</span>
      <span v-if="project.infinite" class="project-card__kind">∞ {{ t('Без лимита') }}</span>
    </div>

    <div class="project-card__body">
      <ProgressRing
        v-if="!project.cover_image && project.total !== null"
        :value="progress"
        :infinite="project.infinite"
        :full="project.name === 'Общий проект'"
        :label="progressAriaLabel"
      />
      <div class="project-card__summary">
        <div class="project-card__title-row">
          <h2>{{ project.name }}</h2>
        </div>
        <div v-if="project.total !== null" class="project-card__progress-copy">
          <strong>
            <AnimatedNumber :value="project.total" :digits="project.unit === 'symbols' ? 0 : 2" />
            <template v-if="!compact || project.infinite">{{ ' ' + locale.formatUnit(project.unit, project.total) }}</template>
          </strong>
          <span>
            /
            <template v-if="project.infinite">{{ t('Без лимита') }}</template>
            <template v-else><AnimatedNumber :value="project.goal ?? 0" :digits="project.unit === 'symbols' ? 0 : 2" /> {{ locale.formatUnit(project.unit, project.goal ?? 0) }}</template>
          </span>
        </div>
        <ProgressBar
          v-if="project.cover_image"
          class="project-card__cover-progress"
          :value="progress"
          :label="progressAriaLabel"
        />
      </div>
    </div>

    <slot />

    <footer class="project-card__meta">
      <span :class="{ 'project-card__deadline--overdue': isOverdue }">
        <IonIcon :icon="calendarClearOutline" aria-hidden="true" />
        <span>{{ locale.formatDate(project.deadline) }}</span>
        <span v-if="isOverdue" class="visually-hidden"> — {{ t('срок прошёл') }}</span>
      </span>
      <span v-if="project.stages_enabled">
        <IonIcon :icon="layersOutline" aria-hidden="true" />
        {{ stageCountLabel }}
      </span>
    </footer>
  </div>
</template>

<style scoped src="./project-card.css"></style>
