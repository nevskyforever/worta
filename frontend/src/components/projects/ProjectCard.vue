<script setup lang="ts">
import { computed } from 'vue'

import { showProjectStreak } from '@/core/progress/streakPreferences'
import { useProjectPresentation } from '@/composables/useProjectPresentation'
import ProjectCardContent from './ProjectCardContent.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import { useLocaleStore } from '@/stores/locale'
import type { Project } from '@/types/api'

const props = withDefaults(defineProps<{
  project: Project
  streaksEnabled?: boolean
  activityThreshold?: number
  draggable?: boolean
  showDragHandle?: boolean
}>(), {
  streaksEnabled: false,
  draggable: false,
  showDragHandle: false,
})
const emit = defineEmits<{
  context: [event: MouseEvent, project: Project]
  dragstart: [event: DragEvent, project: Project]
  dragend: []
  pointerdown: [event: PointerEvent, project: Project]
}>()
const locale = useLocaleStore()
const t = locale.translate
const presentation = useProjectPresentation(() => props.project)

const isOverdue = computed(() => {
  if (!props.project.deadline || props.project.status !== 'активен') return false
  return props.project.deadline.slice(0, 10) < props.project.planning_date
})

const showStreak = computed(() =>
  props.streaksEnabled
  && showProjectStreak(props.project, props.project.stages.length, props.activityThreshold),
)

</script>

<template>
  <article
    class="project-card"
    :class="[
      `project-card--${project.status.replaceAll(' ', '-')}`,
      { 'project-card--with-cover': project.cover_image, 'project-card--sortable': showDragHandle },
    ]"
    :data-project-id="project.id"
    :draggable="draggable"
    @contextmenu.prevent="emit('context', $event, project)"
    @dragstart="emit('dragstart', $event, project)"
    @dragend="emit('dragend')"
  >
    <RouterLink
      class="project-card__link"
      :class="{ 'project-card__link--with-cover': project.cover_image }"
      :to="{ name: 'project-detail', params: { projectId: project.id } }"
      :aria-label="`${t('Открыть проект')}: ${project.name}`"
    >
      <img
        v-if="project.cover_image"
        class="project-card__cover"
        :src="project.cover_image"
        alt=""
      />
      <ProjectCardContent :project="project" :status-label="presentation.statusLabel" :progress="presentation.progress"
        :is-overdue="isOverdue" :stage-count="project.stages.length">
        <StreakBadge
          v-if="showStreak"
          class="project-card__streak"
          :length="project.streak_length"
          :status="project.streak_status"
          scope="project"
          compact
        />

      </ProjectCardContent>
    </RouterLink>
    <button
      v-if="showDragHandle"
      class="project-card__drag-handle"
      type="button"
      :aria-label="`${t('Свободный порядок')}: ${project.name}`"
      :title="t('Свободный порядок')"
      @click.stop.prevent
      @contextmenu.stop
      @pointerdown.stop.prevent="emit('pointerdown', $event, project)"
    >
      <span aria-hidden="true">⠿</span>
    </button>
  </article>
</template>

<style scoped src="./project-card.css"></style>
