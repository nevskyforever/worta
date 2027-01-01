<script setup lang="ts">
import ProjectsHeader from "@/components/projects/ProjectsHeader.vue"
import ProjectToolbar from '@/components/projects/ProjectToolbar.vue'
import { useProjectPointerDrag } from '@/components/projects/useProjectPointerDrag'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  IonContent,
  IonIcon,
  IonPage,
  onIonViewWillEnter,
  onIonViewWillLeave,
} from '@ionic/vue'
import {
  chevronDownOutline,
  chevronForwardOutline,
  folderOpenOutline,
} from 'ionicons/icons'

import ProjectCard from '@/components/projects/ProjectCard.vue'
import ProjectCreateDialog from '@/components/projects/ProjectCreateDialog.vue'
import FolderDialog from '@/components/projects/FolderDialog.vue'
import WorkspaceSummaries from '@/components/projects/WorkspaceSummaries.vue'
import ProjectResults from '@/components/projects/ProjectResults.vue'
import ContextActionMenu, { type ContextAction } from '@/components/ui/ContextActionMenu.vue'
import { projectsApi } from '@/api/projects'
import { apiErrorMessage } from '@/api/client'
import { integrationsApi } from '@/api/integrations'
import { settingsApi } from '@/api/settings'
import { diagnostics } from '@/diagnostics/service'
import { useLocaleStore } from '@/stores/locale'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useNotificationsStore } from '@/stores/notifications'
import { useProjectsStore } from '@/stores/projects'
import { announceDataChange, onDataChange } from '@/services/dataChanges'
import { syncBatchNotification } from '@/utils/syncNotifications'
import { activityThreshold } from '@/core/progress/streakPreferences'
import type { SettingsValues } from '@/types/content'
import { todayIsoDate, writingDayIsoDate } from '@/utils/projectPlanning'
import type {
  GlobalStreakSummary,
  Project,
  ProjectCreate,
  ProjectFolder,
  ProjectSort,
  ProjectStatus,
  TodaySummary,
} from '@/types/api'

type StatusFilter = 'all' | ProjectStatus

const route = useRoute()
const router = useRouter()
const store = useProjectsStore()
const locale = useLocaleStore()
const notifications = useNotificationsStore()
const t = locale.translate

function queryValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function routeStatus(): StatusFilter | null {
  const value = queryValue(route.query.status)
  return value === 'all' || value === 'активен' || value === 'в архиве' || value === 'завершен'
    ? value
    : null
}

function routeSort(): ProjectSort | null {
  const value = queryValue(route.query.sort)
  return value === 'manual' || value === 'name' || value === 'deadline' || value === 'progress' || value === 'updated'
    ? value
    : null
}

function initialStatus(): StatusFilter {
  return routeStatus() ?? 'all'
}

function initialSort(): ProjectSort {
  return routeSort() ?? 'manual'
}

const search = ref(queryValue(route.query.search))
const debouncedSearch = ref(search.value)
const status = ref<StatusFilter>(initialStatus())
const sort = ref<ProjectSort>(initialSort())
const folders = ref<ProjectFolder[]>([])
const collapsedFolderIds = ref(new Set<string>())
const draggedProjectId = ref<string | null>(null)
const contextProject = ref<Project | null>(null)
const contextPosition = ref({ x: 0, y: 0 })
const createDialogOpen = ref(false)
const folderDialogOpen = ref(false)
const folderBeingEdited = ref<ProjectFolder | null>(null)
const todaySummary = ref<TodaySummary | null>(null)
const showTodaySummary = ref(false)
const streaksEnabled = ref(false)
const streakSettings = ref<SettingsValues>()
const gameModeEnabled = ref(false)
const globalStreak = ref<GlobalStreakSummary | null>(null)
const localSyncAvailable = ref(false)
const cloud = useCloudSessionStore()
const cloudConnected = computed(() => cloud.supported && cloud.authenticated && cloud.hasProvisionedKey)
// A background transfer may already be running. A manual request attaches
// to it through syncAll(), and gets its own visible progress immediately.
const syncAllRunning = computed(() => !!notifications.activeSync || (cloudConnected.value && cloud.busy))
const preferencesReady = ref(false)
const createPlanningDate = ref(todayIsoDate())
const cardVersions = ref<Record<string, number>>({})
const previousCardSignatures = new Map<string, string>()
const pendingCardAnimations = new Set<string>()
const projectDragMimeType = 'application/x-nfprogress-project-id'
let projectViewActive = false
let disposed = false
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let preferencesController: AbortController | undefined
let preferenceSaveChain: Promise<void> = Promise.resolve()
let stopDataChanges: (() => void) | undefined

const hasFilters = computed(
  () => search.value.trim().length > 0 || status.value !== 'all',
)
const canReorderProjects = computed(() => sort.value === 'manual')
const canMoveProjectsToFolders = computed(() => folders.value.length > 0)
const canDragProjects = computed(() => canReorderProjects.value || canMoveProjectsToFolders.value)
const projectGroups = computed(() => {
  const orderedProjects = store.projects
  const groups = [
    { id: null as string | null, name: t('Без папки'), projects: orderedProjects.filter((project) => !project.folder_id) },
    ...folders.value.map((folder) => ({
      id: folder.id as string | null,
      name: folder.name,
      projects: orderedProjects.filter((project) => project.folder_id === folder.id),
    })),
  ]
  return groups.filter((group) => group.projects.length || group.id !== null)
})

function isFolderCollapsed(folderId: string | null): boolean {
  return folderId !== null && collapsedFolderIds.value.has(folderId)
}

function toggleFolder(folderId: string): void {
  const next = new Set(collapsedFolderIds.value)
  if (next.has(folderId)) next.delete(folderId)
  else next.add(folderId)
  collapsedFolderIds.value = next
}

function currentListQuery() {
  return {
    search: debouncedSearch.value,
    sort: sort.value,
    status: status.value === 'all' ? undefined : status.value,
  }
}

function loadProjects(): void {
  void store.load(currentListQuery())
}

let summaryRevision = 0
async function loadTodaySummary(signal?: AbortSignal) {
  const revision = ++summaryRevision
  const summary = await projectsApi.today(signal, streakSettings.value?.start_day_time).catch(() => null)
  if (revision === summaryRevision && !signal?.aborted) todaySummary.value = summary
}

function refreshWorkspaceSummaries(): void {
  if (showTodaySummary.value) void loadTodaySummary()
  if (streaksEnabled.value) {
    void projectsApi.globalStreak().then((summary) => { globalStreak.value = summary }).catch(() => undefined)
  }
}

function projectAnimationSignature(project: Project): string {
  return JSON.stringify({
    total: project.total,
    goal: project.goal,
    progress: project.progress,
    deadline: project.deadline,
    status: project.status,
    todayGoal: project.today_goal,
    personalGoal: project.personal_goal,
    streak: [project.streak_status, project.streak_length, project.max_streak],
    stages: project.stages.map((stage) => [
      stage.id, stage.total, stage.goal, stage.progress, stage.deadline,
      stage.status, stage.today_goal, stage.streak_status, stage.streak_length,
    ]),
  })
}

function restartCardAnimation(projectId: string): void {
  cardVersions.value = {
    ...cardVersions.value,
    [projectId]: (cardVersions.value[projectId] ?? 0) + 1,
  }
}

function preferenceStatus(value: unknown): StatusFilter | null {
  if (value === 'all' || value === 'активен' || value === 'в архиве' || value === 'завершен') {
    return value
  }
  const legacy: Record<string, ProjectStatus> = {
    Активен: 'активен',
    'В архиве': 'в архиве',
    Завершен: 'завершен',
  }
  return typeof value === 'string' ? legacy[value] ?? null : null
}

function preferenceSort(value: unknown): ProjectSort | null {
  if (value === 'manual' || value === 'name' || value === 'deadline' || value === 'progress' || value === 'updated') {
    return value
  }
  const legacy: Record<string, ProjectSort> = {
    Название: 'name',
    Дедлайн: 'deadline',
    Прогресс: 'progress',
  }
  return typeof value === 'string' ? legacy[value] ?? null : null
}

function enabledSetting(value: unknown): boolean {
  // Existing settings files are normally boolean, but early legacy saves can
  // contain serialized truthy equivalents.
  return value === true || value === 1 || value === 'true' || value === 'True'
}

function synchronizeRoute(): void {
  const query: Record<string, string> = {}
  if (debouncedSearch.value.trim()) query.search = debouncedSearch.value.trim()
  if (status.value !== 'all') query.status = status.value
  if (sort.value !== 'manual') query.sort = sort.value
  void router.replace({ query })
}

function persistListPreferences(): void {
  const values = {
    frontend_project_filter: status.value,
    frontend_project_sort: sort.value,
  }
  preferenceSaveChain = preferenceSaveChain
    .then(() => settingsApi.update(values))
    .then(() => undefined)
    .catch(() => {
      // List filtering remains usable when a noncritical view preference cannot save.
    })
}

async function initializeWorkspace(): Promise<void> {
  preferencesController?.abort()
  const controller = new AbortController()
  preferencesController = controller
  try {
    const settings = await settingsApi.get(controller.signal)
    try {
      folders.value = await projectsApi.folders(controller.signal)
    } catch {
      folders.value = []
    }
    if (routeStatus() === null) {
      status.value = preferenceStatus(
        settings.values.frontend_project_filter ?? settings.values.project_filter,
      ) ?? status.value
    }
    if (routeSort() === null) {
      sort.value = preferenceSort(
        settings.values.frontend_project_sort ?? settings.values.project_sort,
      ) ?? sort.value
    }
    showTodaySummary.value = enabledSetting(settings.values.show_written_today_in_all_projects)
    streaksEnabled.value = enabledSetting(settings.values.global_streak)
    streakSettings.value = settings.values
    gameModeEnabled.value = enabledSetting(settings.values.game_mode)
    localSyncAvailable.value = settings.capabilities.local_file_sync === true
    createPlanningDate.value = writingDayIsoDate(settings.values.start_day_time)
    const summaryRequests: Promise<void>[] = []
    if (showTodaySummary.value) {
      summaryRequests.push(loadTodaySummary(controller.signal))
    }
    if (streaksEnabled.value) {
      summaryRequests.push(
        projectsApi.globalStreak(controller.signal)
          .then((summary) => { globalStreak.value = summary })
          .catch(() => { globalStreak.value = null }),
      )
    }
    await Promise.all(summaryRequests)
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'AbortError') return
    todaySummary.value = null
    globalStreak.value = null
    streaksEnabled.value = false
    gameModeEnabled.value = false
  } finally {
    if (controller.signal.aborted || preferencesController !== controller) return
    preferencesReady.value = true
    synchronizeRoute()
    loadProjects()
  }
}

async function synchronizeAll(projectId?: string): Promise<void> {
  if ((!localSyncAvailable.value && !cloudConnected.value) || syncAllRunning.value) return
  const notice = notifications.beginSync()
  if (!notice) return
  let message = t('Синхронизация завершена')
  let kind: 'success' | 'warning' | 'error' = 'success'
  const includeCloud = !projectId && cloudConnected.value
  const account = cloud.username
  try {
    // Capture file changes before publishing the connected projects.
    if (localSyncAvailable.value) {
      try {
        const result = await synchronizeSources(projectId)
        if (result.failed) {
          kind = 'warning'
          message = t('Не удалось синхронизировать источников: {count}.', { count: result.failed })
        } else if (!includeCloud && result.checked) {
          message = syncBatchNotification(result, t, locale.formatNumber, locale.formatUnit).message
        }
      } catch {
        kind = 'error'
        message = t('Не удалось прочитать источник синхронизации.')
      }
    }
    if (includeCloud) {
      const connected = () => cloudConnected.value && account === cloud.username
      const sourceWarning = kind === 'success' ? '' : `${message} `
      if (connected() && cloud.status === 'key_locked') {
        if (kind === 'success') kind = 'warning'
        message = sourceWarning + t('Введите пароль шифрования')
        if (!disposed) await router.push({ name: 'settings' })
      } else {
        notice.syncPhase = 'cloud'
        if (connected()) await cloud.syncAll()
        if (connected() && cloud.status === 'completed' && !cloud.incompleteSync) {
          if (kind === 'success' && cloud.notificationSyncError) {
            kind = 'warning'
            message = t('Обмен изменениями завершён. Не удалось обновить уведомления.')
          } else if (kind === 'success') message = t('Обмен изменениями завершён')
        } else {
          const pending = cloud.status === 'remaining_work' || cloud.status === 'blocked'
          if (kind !== 'error') kind = pending ? 'warning' : 'error'
          const warning = connected() ? cloud.projectBindingWarning : null
          message = sourceWarning + (cloud.formatWarning ?? t(warning ?? 'Часть изменений ещё не синхронизирована.'))
        }
      }
    }
    if (disposed) return
    notice.syncPhase = 'refresh'
    await Promise.all([
      store.load(currentListQuery()),
      showTodaySummary.value ? loadTodaySummary() : Promise.resolve(),
      streaksEnabled.value
        ? projectsApi.globalStreak().then((summary) => { globalStreak.value = summary }).catch(() => undefined)
        : Promise.resolve(),
    ])
  } catch (error) {
    diagnostics.failure('sync', 'sync_phase', error, undefined, {}, 'desktop_sync_phase')
    kind = 'error'
    message = t('Не удалось завершить действие')
  } finally {
    notice.message = message
    notice.kind = kind
    notice.syncPhase = 'finished'
  }
}

async function synchronizeSources(projectId?: string) {
  const start = Date.now()
  const correlation = diagnostics.record('documents', 'documents_sync', 'started')
  const result = await (projectId ? integrationsApi.runProjectSyncs(projectId) : integrationsApi.runAllSync())
    .catch(error => {
      diagnostics.failure('documents', 'documents_sync', error, correlation, {}, 'desktop_word')
      throw error
    })
  diagnostics.record('documents', 'documents_sync', 'sync_result', correlation, {
    count: result.checked, applied: result.changed, pending: result.failed, duration_ms: Date.now() - start,
  }, result.failed ? 'warning' : 'info')
  if (result.failed) diagnostics.failure('documents', 'documents_sync', 'sync_failed', correlation,
    { pending: result.failed }, 'desktop_word')
  const latestGame = [...result.items]
    .reverse()
    .find((item) => item.progress?.game)?.progress?.game
  if (latestGame) {
    notifications.setGameHistory(latestGame.state.notifications)
    announceDataChange('game-sync')
  }
  return result
}

function clearFilters(): void {
  search.value = ''
  debouncedSearch.value = ''
  status.value = 'all'
}

function openCreateDialog(): void {
  store.clearCreateError()
  createDialogOpen.value = true
}

function closeCreateDialog(): void {
  createDialogOpen.value = false
  store.clearCreateError()
}

async function createProject(payload: ProjectCreate): Promise<void> {
  const project = await store.create(payload)
  if (!project) return
  createDialogOpen.value = false
  await router.push({ name: 'project-detail', params: { projectId: project.id } })
}

function openProjectContext(event: MouseEvent, project: Project): void {
  contextProject.value = project
  contextPosition.value = { x: event.clientX, y: event.clientY }
}

const contextActions = computed<ContextAction[]>(() => {
  const project = contextProject.value
  if (!project) return []
  const shared = project.name === 'Общий проект'
  const actions: ContextAction[] = []
  if (project.status !== 'завершен' && !shared) actions.push({ id: 'edit', label: t('Изменить') })
  if (project.status !== 'завершен' && !shared) {
    actions.push({ id: 'archive', label: project.status === 'в архиве' ? t('Вернуть в активные') : t('В архив') })
  }
  if (
    project.status !== 'завершен' && !shared && !project.infinite
    && project.goal !== null && project.total >= project.goal
  ) actions.push({ id: 'complete', label: t('Завершить') })
  if (
    localSyncAvailable.value && project.sync_available && project.status !== 'завершен'
    && project.work_method !== 'app'
  ) {
    actions.push({ id: 'sync', label: t('Синхронизировать') })
  }
  const availableFolders = folders.value.filter((folder) => folder.id !== project.folder_id)
  const onlyAvailableFolder = availableFolders[0]
  if (availableFolders.length === 1 && onlyAvailableFolder) {
    const folder = onlyAvailableFolder
    actions.push({ id: `folder:${folder.id}`, label: t('В папку «{name}»', { name: folder.name }), separator: actions.length > 0 })
  } else if (availableFolders.length > 1) {
    actions.push({
      id: 'folder-menu',
      label: t('В папку'),
      separator: actions.length > 0,
      children: availableFolders.map((folder) => ({
        id: `folder:${folder.id}`,
        label: folder.name,
      })),
    })
  }
  if (project.folder_id) actions.push({ id: 'folder:', label: t('Убрать из папки') })
  if (!shared) actions.push({ id: 'delete', label: t('Удалить'), danger: true, separator: true })
  return actions
})

async function handleContextAction(action: ContextAction): Promise<void> {
  const project = contextProject.value
  contextProject.value = null
  if (!project) return
  try {
    if (action.id === 'edit') {
      await router.push({ name: 'project-detail', params: { projectId: project.id }, query: { edit: '1' } })
      return
    }
    if (action.id === 'archive') await projectsApi.setArchived(project.id, project.status !== 'в архиве')
    if (action.id === 'complete') {
      if (!window.confirm(t('Завершить проект «{name}»? После этого он будет доступен только для просмотра.', { name: project.name }))) return
      await projectsApi.complete(project.id)
    }
    if (action.id === 'delete') {
      if (!window.confirm(t('Удалить проект «{name}» и все связанные данные? Это действие нельзя отменить.', { name: project.name }))) return
      await projectsApi.remove(project.id)
    }
    if (action.id === 'sync') {
      if (syncAllRunning.value) return
      if (project.work_method === 'manual') {
        if (!window.confirm(t('Синхронизация будет получать записи только из внешнего файла. Ручной ввод и текстовый редактор станут недоступны до следующей смены метода. Переключить метод и продолжить?'))) return
        await projectsApi.update(project.id, { work_method: 'sync' })
      }
      await synchronizeAll(project.id)
      return
    }
    if (action.id.startsWith('folder:')) {
      await projectsApi.update(project.id, { folder_id: action.id.slice('folder:'.length) || null })
    }
    loadProjects()
  } catch (error) {
    notifications.error(t(apiErrorMessage(error)))
  }
}

function openCreateFolderDialog(): void {
  folderBeingEdited.value = null
  folderDialogOpen.value = true
}

function openRenameFolderDialog(folder: ProjectFolder): void {
  folderBeingEdited.value = folder
  folderDialogOpen.value = true
}

function closeFolderDialog(): void {
  folderDialogOpen.value = false
  folderBeingEdited.value = null
}

async function saveFolder(name: string): Promise<void> {
  try {
    const folder = folderBeingEdited.value
    if (folder) {
      const updated = await projectsApi.updateFolder(folder.id, name)
      folders.value = folders.value.map((item) => item.id === folder.id ? updated : item)
    } else {
      folders.value = [...folders.value, await projectsApi.createFolder(name)]
    }
    closeFolderDialog()
  } catch (error) { notifications.error(t(apiErrorMessage(error))) }
}

async function deleteFolder(folder: ProjectFolder): Promise<void> {
  if (!window.confirm(t('Удалить папку «{name}»? Проекты останутся без папки.', { name: folder.name }))) return
  try {
    await projectsApi.removeFolder(folder.id)
    folders.value = folders.value.filter((item) => item.id !== folder.id)
    const nextCollapsed = new Set(collapsedFolderIds.value)
    nextCollapsed.delete(folder.id)
    collapsedFolderIds.value = nextCollapsed
    loadProjects()
  } catch (error) { notifications.error(t(apiErrorMessage(error))) }
}

function startProjectDrag(event: DragEvent, project: Project): void {
  if (!canDragProjects.value) { event.preventDefault(); return }
  draggedProjectId.value = project.id
  if (event.dataTransfer) {
    // A data item is required for native drag-and-drop in Firefox and Safari.
    // It also preserves the source when the drag crosses a Vue component boundary.
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(projectDragMimeType, project.id)
    event.dataTransfer.setData('text/plain', project.id)
  }
}

async function reorderProject(
  sourceId: string,
  targetProject: Project,
  targetFolderId: string | null,
): Promise<void> {
  draggedProjectId.value = null
  if (!sourceId || sourceId === targetProject.id) return
  const ordered = projectGroups.value.flatMap((group) => group.projects.map((project) => project.id))
  const from = ordered.indexOf(sourceId)
  const to = ordered.indexOf(targetProject.id)
  if (from < 0 || to < 0) return
  ordered.splice(from, 1)
  const targetIndex = ordered.indexOf(targetProject.id)
  ordered.splice(from < to ? targetIndex + 1 : targetIndex, 0, sourceId)
  const sourceProject = store.projects.find((project) => project.id === sourceId)
  if (!sourceProject) return
  try {
    if (sourceProject.folder_id !== targetFolderId) {
      await projectsApi.update(sourceId, { folder_id: targetFolderId })
    }
    if (!await store.reorderProjects(ordered)) return
    await store.load(currentListQuery())
  } catch (error) {
    notifications.error(t(apiErrorMessage(error)))
  }
}

async function dropProject(
  event: DragEvent,
  targetProject: Project,
  targetFolderId: string | null,
): Promise<void> {
  const sourceId = event.dataTransfer?.getData(projectDragMimeType)
    || event.dataTransfer?.getData('text/plain')
    || draggedProjectId.value
  if (!sourceId) return
  if (canReorderProjects.value) await reorderProject(sourceId, targetProject, targetFolderId)
  else await moveProjectToFolder(sourceId, targetFolderId)
}

async function moveProjectToFolder(sourceId: string, targetFolderId: string | null): Promise<void> {
  const sourceProject = store.projects.find((project) => project.id === sourceId)
  if (!sourceProject) return
  if (sourceProject.folder_id === targetFolderId) return
  try {
    await projectsApi.update(sourceId, { folder_id: targetFolderId })
    await store.load(currentListQuery())
  } catch (error) {
    notifications.error(t(apiErrorMessage(error)))
  }
}

async function dropProjectIntoFolder(event: DragEvent, targetFolderId: string | null): Promise<void> {
  const sourceId = event.dataTransfer?.getData(projectDragMimeType)
    || event.dataTransfer?.getData('text/plain')
    || draggedProjectId.value
  if (sourceId) await moveProjectToFolder(sourceId, targetFolderId)
}

const {start, clearProjectPointerDrag} = useProjectPointerDrag((id, folder, target) => {
  const project = store.projects.find(item => item.id === target)
  if (project && canReorderProjects.value) void reorderProject(id, project, folder)
  else void moveProjectToFolder(id, folder)
})

function startProjectPointer(event: PointerEvent, project: Project): void {
  if (canDragProjects.value) start(event, project.id)
}

watch(search, (value) => {
  clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debouncedSearch.value = value
  }, 250)
})

watch(
  [debouncedSearch, status, sort],
  () => {
    if (!preferencesReady.value) return
    synchronizeRoute()
    persistListPreferences()
    loadProjects()
  },
)

watch(
  () => store.projects.map((project) => [project.id, projectAnimationSignature(project)] as const),
  (entries) => {
    const currentIds = new Set(entries.map(([id]) => id))
    for (const [id, signature] of entries) {
      const previous = previousCardSignatures.get(id)
      previousCardSignatures.set(id, signature)
      if (previous === undefined || previous === signature) continue
      if (projectViewActive) restartCardAnimation(id)
      else pendingCardAnimations.add(id)
    }
    for (const id of previousCardSignatures.keys()) {
      if (!currentIds.has(id)) previousCardSignatures.delete(id)
    }
  },
  { deep: true },
)

onMounted(() => {
  void initializeWorkspace()
  window.addEventListener('nfprogress:new-project', openCreateDialog)
  stopDataChanges = onDataChange((scope) => {
    if (scope === 'quick-notes') return
    if (scope === 'projects') {
      loadProjects()
      refreshWorkspaceSummaries()
      return
    }
    void initializeWorkspace()
  })
})
onIonViewWillEnter(() => {
  projectViewActive = true
  for (const id of pendingCardAnimations) restartCardAnimation(id)
  pendingCardAnimations.clear()
})
onIonViewWillLeave(() => { projectViewActive = false })
onBeforeUnmount(() => {
  disposed = true
  clearTimeout(debounceTimer)
  preferencesController?.abort()
  store.cancelList()
  clearProjectPointerDrag()
  stopDataChanges?.()
  window.removeEventListener('nfprogress:new-project', openCreateDialog)
})
</script>

<template>
  <IonPage>
    <IonContent :fullscreen="true" class="projects-content">
      <div class="projects-workspace">
        <ProjectsHeader :local-sync-available="localSyncAvailable || cloudConnected" :sync-all-running="syncAllRunning"
          @sync="synchronizeAll()" @create="openCreateDialog" @folder="openCreateFolderDialog" />

        <WorkspaceSummaries :symbols="showTodaySummary ? todaySummary?.symbols : undefined" :activity="todaySummary?.activity"
          :global-streak="streaksEnabled ? globalStreak : null" :load-streak="projectsApi.globalStreak" />

        <ProjectToolbar v-model:search="search" v-model:status="status" v-model:sort="sort" />

        <ProjectResults :count="store.projectCount" :loading="store.loading" :error="store.error"
          :has-filters="hasFilters" @create="openCreateDialog" @reset="clearFilters" @retry="loadProjects">
          <div class="project-folders" :class="{ 'project-grid--updating': store.loading }">
            <section
              v-for="group in projectGroups"
              :key="group.id ?? 'unfiled'"
              class="project-folder"
              :data-folder-id="group.id ?? ''"
              @dragover="canDragProjects && $event.preventDefault()"
              @drop.prevent="dropProjectIntoFolder($event, group.id)"
            >
              <header v-if="folders.length" class="project-folder__header">
                <h2 class="project-folder__title">
                  <IonIcon :icon="folderOpenOutline" aria-hidden="true" />
                  <span>{{ group.name }}</span>
                </h2>
                <div v-if="group.id">
                  <button
                    class="project-folder__toggle"
                    type="button"
                    :aria-label="isFolderCollapsed(group.id) ? t('Развернуть папку') : t('Свернуть папку')"
                    :title="isFolderCollapsed(group.id) ? t('Развернуть папку') : t('Свернуть папку')"
                    @click="toggleFolder(group.id)"
                  >
                    <IonIcon :icon="isFolderCollapsed(group.id) ? chevronForwardOutline : chevronDownOutline" aria-hidden="true" />
                  </button>
                  <button type="button" @click="openRenameFolderDialog(folders.find((folder) => folder.id === group.id)!)">{{ t('Переименовать') }}</button>
                  <button type="button" class="project-folder__delete" @click="deleteFolder(folders.find((folder) => folder.id === group.id)!)">{{ t('Удалить папку') }}</button>
                </div>
              </header>
              <TransitionGroup v-if="!isFolderCollapsed(group.id)" tag="div" class="project-grid" :aria-label="group.name">
                <ProjectCard
                  v-for="project in group.projects"
                  :key="`${project.id}:${cardVersions[project.id] ?? 0}`"
                  :project="project"
                  :streaks-enabled="streaksEnabled"
                  :activity-threshold="activityThreshold(streakSettings, project.planning_date)"
                  :draggable="canDragProjects"
                  :show-drag-handle="canDragProjects"
                  @context="openProjectContext"
                  @dragstart="startProjectDrag"
                  @dragend="draggedProjectId = null"
                  @pointerdown="startProjectPointer"
                  @dragover.prevent
                  @drop.stop.prevent="dropProject($event, project, group.id)"
                />
              </TransitionGroup>
              <p v-if="!isFolderCollapsed(group.id) && !group.projects.length" class="project-folder__empty">{{ t('Перетащите проект за правый верхний угол карточки или добавьте его через контекстное меню правой кнопки мыши.') }}</p>
            </section>
          </div>
        </ProjectResults>
      </div>
    </IonContent>

    <ProjectCreateDialog
      :open="createDialogOpen"
      :planning-date="createPlanningDate"
      :submitting="store.creating"
      :api-error="store.createError"
      :global-streak-enabled="streaksEnabled"
      :game-mode-enabled="gameModeEnabled"
      @close="closeCreateDialog"
      @submit="createProject"
    />
    <FolderDialog
      :open="folderDialogOpen"
      :initial-name="folderBeingEdited?.name"
      @close="closeFolderDialog"
      @submit="saveFolder"
    />
    <ContextActionMenu
      :open="contextProject !== null"
      :x="contextPosition.x"
      :y="contextPosition.y"
      :label="contextProject ? t('Действия проекта') : ''"
      :actions="contextActions"
      @close="contextProject = null"
      @select="handleContextAction"
    />
  </IonPage>
</template>

<style scoped src="@/components/projects/project-folders.css"></style>
<style scoped src="@/components/projects/project-catalog.css"></style>
<style scoped>
.projects-content {
  --background: var(--nf-color-canvas);
}

.project-mixed-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
  gap: var(--nf-space-4);
  transition: opacity 120ms ease;
}

.project-mixed-grid__covers {
  display: contents;
}

.project-mixed-grid__plain {
  display: grid;
  gap: var(--nf-space-4);
  align-content: start;
}
.project-grid-move,
.project-grid-enter-active,
.project-grid-leave-active { transition: transform 360ms ease, opacity 260ms ease; }
.project-grid-enter-from,
.project-grid-leave-to { opacity: 0; transform: translateY(0.8rem) scale(0.98); }
.project-grid-leave-active { position: absolute; }

@media (min-width: 100rem) {
  .project-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .project-mixed-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@media (max-width: 75rem) {
  .project-grid,
  .project-mixed-grid {
    grid-template-columns: minmax(0, min(100%, 19rem));
    justify-content: center;
  }
}
</style>
