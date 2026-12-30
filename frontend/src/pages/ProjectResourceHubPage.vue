<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { IonContent, IonIcon, IonPage, onIonViewWillEnter } from '@ionic/vue'
import { journalOutline, gitBranchOutline, searchOutline } from 'ionicons/icons'

import QuickNotesInbox from '@/components/notes/QuickNotesInbox.vue'
import { sqliteQuickNotes } from '@/infrastructure/sqlite/notesRepository'
import type { QuickNotesRepository } from '@/core/repositories/notes'
import type { QuickNoteTarget } from '@/types/notes'
import ProjectResourceTile from '@/components/projects/ProjectResourceTile.vue'
import StatePanel from '@/components/ui/StatePanel.vue'
import { openWorkspaceWindow } from '@/platform/workspaceWindows'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import { useProjectsStore } from '@/stores/projects'
import type { Project } from '@/types/api'

type ResourceKind = 'maps' | 'notes'

type ResourceProject = Pick<Project, 'id' | 'name' | 'cover_image' | 'stages_enabled' | 'notes_updated_at' | 'mindmap_updated_at'> & { stages: unknown[] }
const props = defineProps<{
  cloud?: { kind: ResourceKind; search: string; projects: ResourceProject[]; loading: boolean; error: string | null }
  quickNotes?: QuickNotesRepository
  noteTargets?: QuickNoteTarget[]
  targetsLoading?: boolean
  targetError?: string | null
}>()
const emit = defineEmits<{ search: [value: string]; open: [id: string] }>()
const route = useRoute()
const router = useRouter()
const store = useProjectsStore()
const locale = useLocaleStore()
const notifications = useNotificationsStore()
const t = locale.translate
const kind = computed<ResourceKind>(() => props.cloud?.kind ?? (route.name === 'maps' ? 'maps' : 'notes'))
const storageKey = computed(() => `nfprogress:${kind.value}:hub-state`)
const search = ref(props.cloud?.search ?? '')

const inbox = ref<InstanceType<typeof QuickNotesInbox>>()
const showInbox = ref(false)
const repository = computed(() => props.cloud ? props.quickNotes : sqliteQuickNotes)
const targets = computed<QuickNoteTarget[]>(() => {
  if (props.cloud) return props.noteTargets ?? []
  if (store.error) return []
  return store.projects.filter(project => project.status !== 'завершен').map(project => ({
    id: project.id, name: project.name,
    stages: project.stages.filter(stage => stage.status !== 'завершен').map(({ id, name }) => ({ id, name })),
  }))
})

function resourceTimestamp(project: ResourceProject): number {
  const value = kind.value === 'maps' ? project.mindmap_updated_at : project.notes_updated_at
  if (!value) return 0
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : 0
}

const visibleProjects = computed(() => {
  const query = search.value.trim().toLocaleLowerCase(locale.localeTag)
  return (props.cloud?.projects ?? store.projects)
    .filter((project) =>
      !query || project.name.toLocaleLowerCase(locale.localeTag).includes(query),
    )
    .sort((left, right) => resourceTimestamp(right) - resourceTimestamp(left))
})
const title = computed(() => kind.value === 'maps' ? t('Карты проектов') : t('Заметки проектов'))
const description = computed(() => kind.value === 'maps'
  ? t('Выберите проект, чтобы открыть и редактировать его карту.')
  : t('Выберите проект, чтобы открыть и редактировать его заметки.'))
const icon = computed(() => kind.value === 'maps' ? gitBranchOutline : journalOutline)

function target(project: ResourceProject) {
  return { name: kind.value === 'maps' ? 'global-project-map' : 'global-project-notes', params: { projectId: project.id } }
}

async function openHere(project: ResourceProject): Promise<void> {
  if (props.cloud) return emit('open', project.id)
  await router.push(target(project))
}

async function openSeparate(project: ResourceProject): Promise<void> {
  if (props.cloud) {
    const url = router.resolve({ name: 'web-login', query: { section: kind.value }, hash: '#' + encodeURIComponent(project.id) })
    window.open(url.href, '_blank', 'noopener,noreferrer,popup')
    return
  }
  const resolved = router.resolve(target(project))
  try {
    await openWorkspaceWindow(resolved.href, `${project.name} — ${title.value}`)
  } catch {
    notifications.error(t('Не удалось открыть отдельное окно.'))
  }
}

function restoreState(): void {
  if (props.cloud) return
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey.value) ?? '{}') as { search?: unknown }
    if (typeof saved.search === 'string') search.value = saved.search
  } catch { /* optional state */ }
}

watch(kind, () => { showInbox.value = false; restoreState() })
watch(search, (value) => {
  if (props.cloud) return emit('search', value)
  try { localStorage.setItem(storageKey.value, JSON.stringify({ search: value })) } catch { /* optional */ }
})
function loadProjects(): void { if (!props.cloud) void store.load({ sort: 'manual' }) }
onMounted(() => { restoreState(); loadProjects() })
onIonViewWillEnter(() => { loadProjects(); void inbox.value?.load() })
</script>

<template>
  <component :is="cloud ? 'div' : IonPage">
    <component :is="cloud ? 'div' : IonContent" :fullscreen="true" class="resource-hub-content">
      <main class="resource-hub" :class="{ 'notes-hub': kind === 'notes' }">
        <header>
          <p>{{ t('Рабочее пространство') }}</p>
          <h1>{{ showInbox ? t('Быстрые заметки') : title }}</h1>
          <span>{{ showInbox ? t('Выберите, в какой проект или этап перенести заметку.') : description }}</span>
        </header>
        <div v-if="kind === 'notes' && repository" class="notes-sections" role="group" :aria-label="t('Заметки')">
          <button type="button" :aria-pressed="!showInbox" @click="showInbox = false">{{ t('Проекты') }}</button>
          <button type="button" :aria-pressed="showInbox" @click="showInbox = true">{{ t('Быстрые заметки') }}</button>
        </div>
        <QuickNotesInbox v-if="kind === 'notes' && showInbox && repository" ref="inbox"
          :repository="repository" :targets="targets" :targets-loading="cloud ? cloud.loading || targetsLoading : store.loading"
          :target-error="cloud ? targetError || cloud.error : store.error" @moved="loadProjects" />
        <template v-else>
          <label class="resource-search">
            <IonIcon :icon="searchOutline" aria-hidden="true" />
            <input v-model="search" type="search" :placeholder="t('Поиск проектов')" />
          </label>
          <StatePanel v-if="cloud ? cloud.loading : store.loading && !store.projects.length" :title="t('Загружаем проекты')" :message="description" loading />
          <StatePanel v-else-if="cloud ? cloud.error : store.error" :title="t('Не удалось загрузить проекты')" :message="(cloud ? cloud.error : store.error) ?? ''" />
          <div v-else-if="visibleProjects.length" class="resource-grid">
            <ProjectResourceTile v-for="project in visibleProjects" :key="project.id" :name="project.name"
              :icon="icon" :cover="project.cover_image" :staged="project.stages_enabled" :count="project.stages.length"
              separate @open="openHere(project)" @separate="openSeparate(project)" />
          </div>
          <StatePanel v-else :title="t('Ничего не найдено')" :message="t('Создайте проект или измените поисковый запрос.')" :icon="icon" />
        </template>
      </main>
    </component>
  </component>
</template>

<style scoped>
.resource-hub-content { --background: var(--nf-color-canvas); }
.resource-hub { width: min(100%, 91rem); min-height: 100%; margin: 0 auto; padding: calc(var(--nf-space-7) + env(safe-area-inset-top)) clamp(1rem, 3vw, 3.5rem) var(--nf-space-7); }
.resource-hub header p { margin: 0 0 var(--nf-space-2); color: var(--nf-color-accent); font-size: .75rem; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; }
.resource-hub header h1 { margin: 0; font-family: var(--nf-font-serif); font-size: clamp(2rem, 4vw, 2.8rem); }
.resource-hub header span { display: block; margin-top: var(--nf-space-2); color: var(--nf-color-text-muted); }
.resource-search { display: grid; grid-template-columns: auto 1fr; gap: var(--nf-space-2); align-items: center; max-width: 38rem; min-height: 3rem; margin: var(--nf-space-6) 0 var(--nf-space-4); padding: 0 var(--nf-space-3); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface); }
.resource-search input { min-height: 2.8rem; border: 0; outline: 0; background: transparent; color: var(--nf-color-text); }
.resource-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: var(--nf-space-4); }
.notes-hub { padding-bottom: calc(6rem + env(safe-area-inset-bottom)); }
.notes-sections { display: inline-flex; gap: var(--nf-space-1); margin: var(--nf-space-6) 0 var(--nf-space-4); padding: var(--nf-space-1); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-pill); background: var(--nf-color-surface-muted); }
.notes-sections button { min-height: 2.75rem; padding: .55rem clamp(.5rem, 2vw, 1rem); border: 0; border-radius: var(--nf-radius-pill); background: transparent; color: var(--nf-color-text-muted); font-weight: 750; cursor: pointer; }
.notes-sections button[aria-pressed="true"] { background: var(--nf-color-surface-raised); color: var(--nf-color-primary); box-shadow: 0 2px 8px rgb(0 0 0 / 8%); }
.notes-sections + .resource-search { margin-top: 0; }
</style>
