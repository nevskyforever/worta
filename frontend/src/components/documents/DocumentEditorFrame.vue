<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import type { Project } from '@/types/api'
import NFEditorStatusControls from './editor/NFEditorStatusControls.vue'

const props = defineProps<{
  stageId?: string | null
  sharedSource?: boolean
  title: string
  status: string
  processing: boolean
  canRecordText: boolean
  projectEntity?: Project | null
  entityProgressLabel: string
  todayGoalCompleted: boolean
  todayGoalLabel: string
  todayGoalProgressPercent: number
  zoom: number
  typewriterMode: boolean
}>()
const emit = defineEmits<{ back: []; record: []; zoom: [value: number]; toggle: []; rememberView: [] }>()
const shell = ref<HTMLElement | null>(null)
let timer: number | undefined
function schedulePositionSave() {
  if (timer !== undefined) return
  timer = window.setTimeout(() => {
    timer = undefined
    emit('rememberView')
  }, 250)
}
function selectionChanged() {
  const anchor = window.getSelection()?.anchorNode
  if (anchor && shell.value?.contains(anchor)) schedulePositionSave()
}
watch([() => props.zoom, () => props.typewriterMode], schedulePositionSave)
// Mobile browsers may suspend the tab without dispatching pagehide.
function onVisibilityChange() {
  if (document.visibilityState === 'hidden') emit('rememberView')
}
onMounted(() => {
  document.addEventListener('selectionchange', selectionChanged)
  document.addEventListener('visibilitychange', onVisibilityChange)
})
onBeforeUnmount(() => {
  document.removeEventListener('selectionchange', selectionChanged)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.clearTimeout(timer)
})

const t = useLocaleStore().translate
</script>

<template>
  <section class="document-editor-view">
    <header class="document-editor-view__header">
      <div class="document-editor-view__title">
        <button class="document-editor-view__back" type="button" :title="stageId ? t(sharedSource ? 'Вернуться к источнику' : 'Этап') : t('Вернуться к проекту')" :aria-label="stageId ? t(sharedSource ? 'Вернуться к источнику' : 'Этап') : t('Вернуться к проекту')" @click="emit('back')" >← {{ stageId ? t(sharedSource ? 'К источнику' : 'Этап') : t('К проекту') }}</button>
        <div><p class="document-editor-view__eyebrow">{{ t('Текст') }}</p><h1>{{ title }}</h1></div>
      </div>
      <div class="document-editor-view__actions">
        <span aria-live="polite">{{ status }}</span>
        <button class="nf-button" type="button" :disabled="processing || !canRecordText" @click="emit('record')" >
          {{ processing ? t('Сохраняем…') : t('Добавить запись') }}
        </button>
        <slot name="actions" />
      </div>

    </header>
    <slot name="binding" />
    <div class="document-editor-view__workspace">
      <div ref="shell" class="document-editor-view__editor-shell" @scroll.capture="schedulePositionSave">
        <slot />
      </div>
      <footer class="document-editor-view__statusbar" aria-label="Статус документа">
        <div v-if="projectEntity" class="document-editor-view__status-info">
          <span class="document-editor-view__unit-count" aria-live="polite">{{ t('Прогресс') }}: <strong>{{ entityProgressLabel }}</strong></span>
          <span
            v-if="projectEntity.today_goal !== null"
            class="document-editor-view__today-goal"
            :class="{ 'document-editor-view__today-goal--complete': todayGoalCompleted }"
            role="status"
          >
            <template v-if="todayGoalCompleted">{{ t('Цель на день выполнена!') }}</template>
            <template v-else>{{ t('Цель на сегодня') }}: <strong>{{ todayGoalLabel }}</strong></template>
            <span
              class="document-editor-view__today-goal-progress"
              role="progressbar"
              :aria-label="t('Цель на сегодня')"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-valuenow="Math.round(todayGoalProgressPercent)"
            >
              <span class="document-editor-view__today-goal-progress-fill" :style="{ width: `${todayGoalProgressPercent}%` }" />
            </span>
          </span>
        </div>
        <span v-else class="document-editor-view__unit-count">{{ t('Единицы проекта загружаются…') }}</span>
        <NFEditorStatusControls :zoom="zoom" :typewriter-mode="typewriterMode" :translate="t" @toggle-typewriter="emit('toggle')" @zoom="emit('zoom', $event)"  />
      </footer>
    </div>
    <slot name="dialogs" />
  </section>
</template>

<style scoped>
.document-editor-view {
  width: min(100%, 88rem);
  margin: 0 auto;
  padding: var(--nf-space-5);
  color: var(--nf-color-text);
}
.document-editor-view__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: .75rem;
}
.document-editor-view__title { display: grid; gap: .35rem; }
.document-editor-view__back {
  display: inline-flex;
  align-items: center;
  width: max-content;
  min-height: 2rem;
  padding: 0 .45rem;
  color: var(--nf-color-text-muted);
  font: inherit;
  font-size: .85rem;
  font-weight: 700;
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: var(--nf-radius-sm);
}
.document-editor-view__back:hover,
.document-editor-view__back:focus-visible {
  color: var(--nf-color-text);
  background: color-mix(in srgb, var(--nf-color-primary) 10%, transparent);
  outline: none;
}
.document-editor-view__header h1,
.document-editor-view__eyebrow { margin: 0; }
.document-editor-view__eyebrow {
  color: var(--nf-color-text-muted);
  font-size: .78rem;
  font-weight: 800;
  text-transform: uppercase;
}
.document-editor-view__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: .5rem;
}
.document-editor-view__actions span { color: var(--nf-color-text-muted); font-size: .82rem; }
.document-editor-view__workspace {
  display: flex;
  height: calc(100dvh - 12rem);
  min-height: 30rem;
  flex-direction: column;
}
.document-editor-view__editor-shell {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--nf-color-canvas);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg) var(--nf-radius-lg) 0 0;
  box-shadow: var(--nf-shadow-card);
}
:slotted(.document-editor-view__custom-editor) { flex: 1; min-height: 0; }
.document-editor-view__statusbar {
  position: relative;
  z-index: 2;
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-height: 2.8rem;
  padding: .35rem .65rem;
  color: var(--nf-color-text-muted);
  font-size: .82rem;
  background: var(--nf-color-surface);
  border: 1px solid var(--nf-color-border);
  border-top: 0;
  border-radius: 0 0 var(--nf-radius-lg) var(--nf-radius-lg);
}
.document-editor-view__unit-count strong,
.document-editor-view__today-goal strong { color: var(--nf-color-text); }
.document-editor-view__status-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  min-width: 0;
  gap: 1rem;
}
.document-editor-view__today-goal { display: inline-flex; align-items: center; gap: .45rem; }
.document-editor-view__today-goal--complete { color: var(--nf-color-success); font-weight: 700; }
.document-editor-view__today-goal-progress {
  display: block;
  width: 4.5rem;
  height: .36rem;
  overflow: hidden;
  background: color-mix(in srgb, var(--nf-color-primary) 18%, var(--nf-color-canvas));
  border-radius: var(--nf-radius-pill);
}
.document-editor-view__today-goal-progress-fill {
  display: block;
  height: 100%;
  background: var(--nf-color-primary);
  border-radius: inherit;
  transition: width .4s ease-out;
}
.document-editor-view__today-goal--complete .document-editor-view__today-goal-progress-fill {
  background: var(--nf-color-success);
}
@media (max-width: 44rem) {
  .document-editor-view { padding: var(--nf-space-3); }
  .document-editor-view__header { align-items: flex-start; flex-direction: column; }
  .document-editor-view__actions { justify-content: flex-start; }
  .document-editor-view__workspace { height: calc(100dvh - 16rem); min-height: 24rem; }
  .document-editor-view__statusbar { align-items: flex-start; flex-direction: column; }
  :slotted(.document-editor-view__custom-editor) { min-width: 0; }
}
</style>
