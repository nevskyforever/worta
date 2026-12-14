<script setup lang="ts" generic="T extends { projectId: string; name: string | null; origin: 'local' | 'remote'; status: string }">
import { computed, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { closeOutline, cloudOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'
import ProjectSyncControl from './ProjectSyncControl.vue'

const props = defineProps<{
  projects: readonly T[]
  expandedProjectIds?: readonly string[]
  emptyMessage: string
  loading?: boolean
  error?: string | null
  capacity: { used: number; limit: number } | null
}>()
const emit = defineEmits<{ open: []; close: []; import: [id: string] }>()
const t = useLocaleStore().translate
const dialog = ref<HTMLDialogElement>()
const slotsLeft = computed(() => props.capacity
  ? t('Свободно мест для синхронизации: {free} из {limit}', {
      free: Math.max(0, props.capacity.limit - props.capacity.used), limit: props.capacity.limit,
    })
  : t('Лимит синхронизации недоступен.'))
const opened = ref(false)
function show() {
  emit('open')
  opened.value = true
  dialog.value?.showModal()
}
</script>

<template>
  <button type="button" class="nf-button nf-button--secondary project-picker" data-testid="choose-sync-projects" @click="show">
    <IonIcon :icon="cloudOutline" aria-hidden="true" />{{ t('Выбрать проекты для синхронизации') }}
  </button>
  <Teleport to="body">
    <dialog ref="dialog" class="sync-selection" aria-labelledby="sync-selection-title"
      @close="opened = false; $emit('close')">
      <header>
        <div>
          <h2 id="sync-selection-title">{{ t('Проекты облачной синхронизации') }}</h2>
          <p role="status" data-testid="sync-capacity">{{ loading ? t('Загружаем с сервера…') : slotsLeft }}</p>
        </div>
        <button type="button" class="workspace-dialog-close" autofocus :aria-label="t('Закрыть')" @click="dialog?.close()">
          <IonIcon :icon="closeOutline" aria-hidden="true" />
        </button>
      </header>
      <section v-if="opened" class="cloud-sync-card__projects">
        <p>{{ t('Пауза не удаляет данные и не освобождает место.') }}</p>
        <p>{{ t('Пауза действует только на выбранный проект. Остальные подключённые проекты продолжают синхронизироваться.') }}</p>
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="!loading && !error && projects.length === 0">{{ emptyMessage }}</p>
        <article v-for="project in projects" :key="project.projectId" class="cloud-project" :data-project-status="project.status">
          <ProjectSyncControl class="project-row" :project-id="project.projectId" :name="project.name ?? project.projectId" checkbox @import="$emit('import', project.projectId)">
            <div>
              <strong>{{ project.name ?? t('Облачный проект без названия на этом устройстве') }}</strong>
              <small v-if="project.origin === 'remote'">{{ t('Идентификатор') }}: {{ project.projectId }}</small>
            </div>
          </ProjectSyncControl>
          <details v-if="['active', 'initial_sync_completed', 'paused', 'loading', 'blocked'].includes(project.status)"
            :open="expandedProjectIds?.includes(project.projectId)">
            <summary>{{ t('Настройки проекта в облаке') }}</summary>
            <slot :project="project" />
          </details>
          <slot v-else :project="project" />
        </article>
      </section>
    </dialog>
  </Teleport>
</template>

<style scoped>
.project-picker { max-width: 100%; white-space: normal; }
.sync-selection { margin: auto; padding: 0; width: min(44rem, calc(100vw - 2rem)); max-height: calc(100dvh - 2rem); color: var(--nf-color-text); background: var(--nf-color-surface); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-lg); box-shadow: 0 28px 80px rgb(20 30 27 / 25%); }
.sync-selection[open] { display: flex; flex-direction: column; }
.sync-selection::backdrop { background: rgb(0 0 0 / 46%); }
.workspace-dialog-close { flex-shrink: 0; }
header { flex: none; overflow-wrap: anywhere; display: flex; align-items: center; gap: var(--nf-space-3); }
header { justify-content: space-between; padding: var(--nf-space-4); border-bottom: 1px solid var(--nf-color-border); }
h2 { margin: 0 0 var(--nf-space-2); font-family: var(--nf-font-serif); font-size: clamp(1.55rem, 5vw, 2rem); }
p { margin: 0; color: var(--nf-color-text-muted); }
summary { cursor: pointer; color: var(--nf-color-primary); padding-block: .4rem; }
header p { color: var(--nf-color-primary); font-weight: 600; }
.cloud-sync-card__projects { min-height: 0; grid-auto-rows: max-content; overflow-y: auto; overscroll-behavior: contain; padding: var(--nf-space-4); display: grid; grid-template-columns: minmax(0,1fr); gap: var(--nf-space-3); }
.cloud-project { display: grid; min-width: 0; grid-template-columns: minmax(0,1fr); overflow-wrap: anywhere; gap: var(--nf-space-2); padding: var(--nf-space-3); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface-raised); }
.project-row div { min-width: 0; display: grid; gap: var(--nf-space-1); }
.cloud-project small { overflow-wrap: anywhere; color: var(--nf-color-text-muted); }
</style>
