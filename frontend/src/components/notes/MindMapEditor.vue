<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import {
  documentAttachOutline, informationCircleOutline, arrowRedoOutline, arrowUndoOutline, checkmarkOutline, createOutline, gitBranchOutline,
  locateOutline, returnDownForwardOutline, returnUpBackOutline, saveOutline, trashOutline,
} from 'ionicons/icons'

import { nodeLabels } from '@/content/mapControls'
import { apiErrorMessage } from '@/api/client'
import { useMapViewport } from '@/cloud/workPositions'
import { isMapViewport, type MapViewport } from '@/search/mapViewport'
import {presentStatus} from '@/diagnostics/presentation'
import {
  mindMapBridge,
  safeCloudMapDisplay,
  parseMindMapData,
  parseMindMapEvents,
  type MapAppearance,
  type MindMapInitialization,
  type NodeAction,
  type NodeControls,
} from '@/components/notes/mindMapBridge'
import { useProjectsStore } from '@/stores/projects'
import { useLocaleStore } from '@/stores/locale'
import { useThemeStore } from '@/stores/theme'
import type { JsonObject, MindMapResponse, NotesScope, XMindImportResponse } from '@/types/notes'

const props = defineProps<{
  workspace?: boolean
  secureReadOnly?: boolean
  cloud?: boolean
  mobile?: boolean
  map: MindMapResponse
  persist: (data: JsonObject, scope: NotesScope, expectedHeads?: JsonObject, baseline?: JsonObject) => Promise<MindMapResponse>
  importXMind: (file: File, scope: NotesScope) => Promise<XMindImportResponse>
  focusNodeId?: string | null
}>()

const emit = defineEmits<{
  changed: [dirty: boolean]
  saved: [payload: MindMapResponse]
  escape: []
}>()

const locale = useLocaleStore()
const theme = useThemeStore()
const { loadMapViewport, saveMapViewport, rememberMapView } = useMapViewport()
const t = locale.translate
const projectStore = useProjectsStore()
const sharedSource = computed(() => {
  const project = projectStore.currentProject?.id === props.map.project_id ? projectStore.currentProject : projectStore.projects.find(item => item.id === props.map.project_id)
  return project?.name === 'Общий проект'
})
const frame = ref<HTMLIFrameElement | null>(null)
const ready = ref(false)
const saving = ref(false)
const statusMessage = ref(t('Загрузка карты…'))
const errorMessage = ref<string | null>(null)
const showInfo = ref(false)
watch(errorMessage, () => { showInfo.value = false })
const importDialog = ref<HTMLDialogElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const importSheets = ref<Array<{ title: string; data: JsonObject }>>([])
const selectedImportSheet = ref(0)
const importing = ref(false)
let pollTimer: number | null = null
let lastNavigation: MapViewport | undefined
let pendingData: { data: JsonObject; viewport?: MapViewport | null; navigation?: MapViewport } | null = null
let saveTask: Promise<void> | undefined
let initialized = false
let renderedHeads = props.map.expected_heads ? JSON.parse(JSON.stringify(props.map.expected_heads)) as JsonObject : undefined
let confirmedMap: MindMapResponse = { ...props.map, expected_heads: renderedHeads }
let viewportRead: AbortController | undefined
let lastSavedSerialized = props.map.data ? JSON.stringify(props.map.data) : ''
let desktopRendered: string | null = null
let flushingSearch = false
const persistenceScope: NotesScope = {
  projectId: props.map.project_id,
  stageId: props.map.stage_id,
}

declare const __WORTA_MINDMAP_VERSION__: string
const editorSource = `${import.meta.env.BASE_URL}mindmap-assets/${__WORTA_MINDMAP_VERSION__}/index.html`

// The iframe does not inherit the application's theme variables.
function mapAppearance(): MapAppearance {
  const styles = getComputedStyle(document.documentElement)
  const color = (name: string) => styles.getPropertyValue('--nf-color-' + name).trim()
  return {
    type: theme.resolved,
    colors: {
      '--bgcolor': color('canvas'),
      '--color': color('text-muted'),
      '--panel-bgcolor': color('surface-raised'),
      '--panel-color': color('text'),
      '--panel-border-color': color('border'),
    },
  }
}

watch(() => theme.resolved, () => {
  if (initialized) mindMapBridge(frame.value)?.setAppearance(mapAppearance())
}, { flush: 'post' })

function initialPayload(): MindMapInitialization {
  return {
    trackViewport: true,
    workspace: props.workspace,
    appearance: mapAppearance(),
    centerLabel: t('По центру'),
    zoomInLabel: t('Увеличить масштаб'),
    zoomOutLabel: t('Уменьшить масштаб'),
    data: props.map.data
      ? (props.secureReadOnly || props.cloud ? safeCloudMapDisplay(props.map.data) : JSON.parse(JSON.stringify(props.map.data)) as JsonObject)
      : null,
    editorLabel: t('Редактор карты'),
    emptyStageMapText: t(sharedSource.value ? 'Карта не была создана при работе над источником.' : 'Карта не была создана при работе над этапом.'),
    floatingNodeName: t('Свободный узел'),
    floatingNoteName: t('Новая заметка'),
    addFloatingNodeLabel: t('Добавить свободный узел'),
    addFloatingNoteLabel: t('Добавить плавающую заметку'),
    searchMapLabel: t('Поиск по карте'),
    searchPlaceholder: t('Поиск узлов и заметок'),
    nothingFoundText: t('Ничего не найдено'),
    detachBranchLabel: t('Отсоединить ветвь'),
    attachBranchLabel: t('Прикрепить к узлу карты'),
    attachTargetPrompt: t('Выберите родительский узел карты'),
    locale: locale.language,
    loadingText: t('Загрузка карты…'),
    newTopicName: t('Новая тема'),
    readOnly: props.map.read_only,
    rootTopic: props.map.name,
  }
}

const controls = ref<NodeControls>()
const editableWorkspace = computed(() => props.workspace && !props.map.read_only && !props.secureReadOnly)
const showNodeControls = computed(() => editableWorkspace.value && !!controls.value)
const editing = computed(() => props.mobile && showNodeControls.value && controls.value?.editing)
const keyboardStyle = ref<Record<string, string>>({})
let layoutFrame = 0

function updateKeyboard() {
  cancelAnimationFrame(layoutFrame)
  if (!editing.value) return
  const visual = window.visualViewport
  const hostTop = frame.value?.closest('.notes-workspace--map')?.getBoundingClientRect().top ?? 0
  const top = visual?.offsetTop ?? 0
  keyboardStyle.value = {
    top: Math.max(0, top - hostTop) + 'px',
    height: ((visual?.height ?? window.innerHeight) - Math.max(0, hostTop - top)) + 'px',
  }
  layoutFrame = requestAnimationFrame(() => mindMapBridge(frame.value)?.revealInput())
}

watch([editing, () => props.mobile, showNodeControls], () => {
  syncInsets()
  updateKeyboard()
}, { flush: 'post' })
const nodeButtons = computed(() => {
  const state = controls.value
  if (!state) return []
  const labels = nodeLabels[locale.language]
  const buttons: [NodeAction, string, string, boolean][] = [
    state.editing ? ['done', checkmarkOutline, t('Готово'), true] : ['edit', createOutline, t('Изменить'), state.editable],
    ['child', gitBranchOutline, state.labels.addChild, state.editable && !state.note],
    ['sibling', returnDownForwardOutline, state.labels.addSibling, state.branch],
    ['parent', returnUpBackOutline, state.labels.addParent, state.branch && !state.note],
    ['undo', arrowUndoOutline, labels.undo, true],
    ['redo', arrowRedoOutline, labels.redo, true],
    ['remove', trashOutline, state.labels.removeNode, state.branch],
  ]
  return buttons
})

function runAction(action: NodeAction) {
  if (!showNodeControls.value) return
  mindMapBridge(frame.value)?.nodeAction(action)
  pollEvents()
  updateKeyboard()
}

function stopPolling(): void {
  if (pollTimer !== null) window.clearInterval(pollTimer)
  pollTimer = null
}

// The iframe has its own viewport. Pass on the host's safe areas after rotation.
function syncInsets(): void {
  const root = frame.value?.contentDocument?.documentElement
  const host = frame.value?.closest('.notes-workspace--map')
  if (!root || !host) return
  root.classList.toggle('node-editing', !!editing.value)
  root.classList.toggle('touch-map', !!props.mobile)
  const style = getComputedStyle(host)
  for (const edge of ['top', 'left', 'bottom', 'right']) {
    root.style.setProperty('--' + edge, style.getPropertyValue('padding-' + edge))
  }
}

function iframeLoaded(): void {
  viewportRead?.abort()
  stopPolling()
  ready.value = false
  controls.value = undefined
  initialized = false
  errorMessage.value = null
  statusMessage.value = t('Загрузка карты…')
  const bridge = mindMapBridge(frame.value)
  if (!bridge) {
    errorMessage.value = t('Не удалось загрузить редактор карты.')
    return
  }
  try {
    if (props.workspace) syncInsets()
    bridge.initialize(initialPayload())
    // The renderer fills defaults during initialization. Opening a blank cloud
    // map must not publish these as a user edit.
    if (props.cloud) lastSavedSerialized = JSON.stringify(parseMindMapData(bridge.getDataString()))
    else if (!props.map.read_only) {
      desktopRendered = bridge.getDataString(false)
      if (desktopRendered && props.map.data) lastSavedSerialized = desktopRendered
    }
    initialized = true
    frame.value?.contentWindow?.addEventListener('keydown', handleFrameKeydown, true)
    pollTimer = window.setInterval(pollEvents, 150)
    pollEvents()
    if (confirmedMap.data && !props.focusNodeId) {
      const read = new AbortController()
      viewportRead = read
      void loadMapViewport(confirmedMap, read.signal).then(view => {
        if (!read.signal.aborted && !props.focusNodeId && isMapViewport(view)) bridge.restoreViewport(view)
      }).catch(() => undefined) // The map stays usable without a saved position.
    }
  } catch (reason) {
    errorMessage.value = reason instanceof Error ? reason.message : t('Не удалось загрузить редактор карты.')
  }
}

function handleFrameKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  const doc = frame.value?.contentDocument
  if (doc?.activeElement?.closest('#input-box') || doc?.querySelector('.nfprogress-search-panel.open')) return
  event.preventDefault()
  const contextMenu = doc?.querySelector<HTMLElement>('.context-menu:not([hidden])')
  if (contextMenu) contextMenu.hidden = true
  else emit('escape')
}

function dismissInfo(): boolean {
  if (!showInfo.value) return false
  showInfo.value = false
  return true
}

function pollEvents(closing = false): void {
  const bridge = mindMapBridge(frame.value)
  if (!bridge || !initialized) return
  let payload: string
  try {
    payload = bridge.takeEvents()
    if (editableWorkspace.value && bridge.nodeControls) {
      const next = bridge.nodeControls()
      const current = controls.value
      if (!current || current.editing !== next.editing || current.editable !== next.editable
        || current.branch !== next.branch || current.note !== next.note) controls.value = next
    }
  } catch {
    errorMessage.value = t('Связь с редактором карты прервана.')
    stopPolling()
    return
  }
  for (const event of parseMindMapEvents(payload)) {
    // On close flushCurrentMap reads the final editor data directly. Do not
    // also submit an earlier autosave or restart a pending search here.
    if (closing && event.type !== 'viewport') continue
    if (event.type === 'ready') {
      ready.value = true
      statusMessage.value = props.map.read_only
        ? t('Карта доступна только для просмотра.')
        : t('Карта готова.')
      // Wait until the iframe has laid out the topic labels.
      if (props.focusNodeId) frame.value?.contentWindow?.requestAnimationFrame(() => {
        if (props.focusNodeId) bridge.focusNode(props.focusNodeId)
      })
    } else if (event.type === 'viewport') {
      viewportRead?.abort()
      lastNavigation = event.viewport
      rememberMapView(confirmedMap, event.viewport)
    } else if (event.type === 'changed') {
      viewportRead?.abort()
      emit('changed', true)
      statusMessage.value = t('Есть несохранённые изменения.')
    } else if (event.type === 'save') {
      const data = parseMindMapData(event.payload)
      if (data) queueSave(data, event.viewport)
      else errorMessage.value = t('Редактор вернул повреждённые данные карты.')
    } else if (event.type === 'error' || event.type === 'exportError') {
      errorMessage.value = event.details || t('Не удалось обработать карту.')
    } else if (event.type === 'status' && event.message) {
      statusMessage.value = event.message
    }
  }
}

function queueSave(data: JsonObject, viewport?: MapViewport | null): void {
  // Undo can return to the last acknowledged state while its replacement
  // is still in flight. Compare only after that request has settled.
  if (!saving.value && JSON.stringify(data) === lastSavedSerialized) {
    if (!errorMessage.value) showSaveStatus()
    return
  }
  pendingData = { data, viewport, navigation: lastNavigation }
  if (!saving.value) saveTask = flushSaves()
}

function showSaveStatus(): void {
  if (pendingData) {
    statusMessage.value = t('Сохраняем карту…')
    return
  }
  const current = frame.value && mindMapBridge(frame.value)?.getDataString(false)
  const confirmed = current === lastSavedSerialized
  if (confirmed) emit('changed', false)
  statusMessage.value = confirmed ? t('Все изменения сохранены.') : t('Есть несохранённые изменения.')
}

async function flushSaves(): Promise<void> {
  saving.value = true
  errorMessage.value = null
  try {
    while (pendingData) {
      const { data: current, viewport, navigation } = pendingData
      pendingData = null
      const serialized = JSON.stringify(current)
      if (serialized === lastSavedSerialized) {
        if (!errorMessage.value) showSaveStatus()
        continue
      }
      statusMessage.value = t('Сохраняем карту…')
      try {
        // The confirmed Web version may also contain changes from other
        // devices that are not in the still-mounted iframe.
        const result = props.cloud
          ? await props.persist(current, persistenceScope, renderedHeads, parseMindMapData(lastSavedSerialized) ?? undefined)
          : await props.persist(current, persistenceScope, renderedHeads)
        if (!props.cloud) desktopRendered = serialized
        // SQLite can reorder keys or normalize defaults. The frame still
        // holds the exact submitted data when only its viewport has changed.
        lastSavedSerialized = serialized
        renderedHeads = result.expected_heads ? JSON.parse(JSON.stringify(result.expected_heads)) as JsonObject : undefined
        const previous = confirmedMap
        confirmedMap = { ...result, expected_heads: renderedHeads }
        // A user can pan while the save is in flight. Keep that newer view
        // here, while other devices receive the position at submission.
        const localView = navigation === lastNavigation ? viewport : lastNavigation
        if (isMapViewport(localView)) rememberMapView(confirmedMap, localView)
        if (isMapViewport(viewport)) {
          // A late acknowledgement must use the position of its own edit.
          void saveMapViewport(confirmedMap, viewport, previous).catch(() => undefined)
        }
        emit('saved', result)
        errorMessage.value = null
        showSaveStatus()
      } catch (reason) {
        // A tab switch may flush the same edit while autosave is in flight.
        // Keep a failed save visible until an explicit retry or a newer edit.
        if ((props.cloud || flushingSearch) && pendingMatches(serialized)) pendingData = null
        const code=typeof reason==='string'?reason:reason instanceof Error?reason.message:''
        if(code.startsWith('map_')){const status=presentStatus('error',code);errorMessage.value=`${t(status.description)} ${t(status.action)}`}
        else errorMessage.value = apiErrorMessage(reason)
        statusMessage.value = t('Карта не сохранена.')
      }
    }
  } finally {
    saving.value = false
    saveTask = undefined
  }
}

function pendingMatches(serialized: string) {
  return pendingData && JSON.stringify(pendingData.data) === serialized
}

function saveNow(): void {
  const bridge = mindMapBridge(frame.value)
  if (!bridge || props.map.read_only) return
  bridge.saveNow()
  pollEvents()
}

async function saveBeforeSwitch(): Promise<boolean> {
  if (props.map.read_only || !initialized) return true
  // Only global search explicitly flushes the Desktop editor. Compare the
  // rendered snapshot so iframe defaults and SQLite key order don't cause a
  // write on selection or a duplicate write on unmount.
  flushingSearch = !props.cloud
  if (flushingSearch && desktopRendered) lastSavedSerialized = desktopRendered
  try {
    saveNow()
    await saveTask
    if (saving.value || errorMessage.value) return false
    return mindMapBridge(frame.value)?.getDataString(false) === lastSavedSerialized
  } finally { flushingSearch = false }
}

function hasUserNodes(): boolean {
  const root = props.map.data?.nodeData
  return isRecord(root) && Array.isArray(root.children) && root.children.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function chooseImportFile(): void {
  fileInput.value?.click()
}

async function handleXMindImport(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  importing.value = true
  errorMessage.value = null
  try {
    const response = await props.importXMind(file, persistenceScope)
    if (!response.sheets.length) throw new Error(t('Карта XMind пуста.'))
    importSheets.value = response.sheets
    selectedImportSheet.value = 0
    if (response.sheets.length === 1) await applyImport()
  } catch (reason) {
    errorMessage.value = apiErrorMessage(reason)
  } finally {
    importing.value = false
  }
}

watch(importSheets, sheets => {
  if (sheets.length) importDialog.value?.showModal()
}, { flush: 'post' })

function cancelImport(): void {
  importSheets.value = []
}

async function applyImport(): Promise<void> {
  const selected = importSheets.value[selectedImportSheet.value]
  if (!selected || props.map.read_only) return
  if (hasUserNodes() && !window.confirm(t('Импорт XMind заменит текущую структуру карты. Продолжить?'))) return
  const bridge = mindMapBridge(frame.value)
  if (!bridge) return
  importSheets.value = []
  viewportRead?.abort()
  bridge.initialize({ ...initialPayload(), data: selected.data })
  lastSavedSerialized = ''
  queueSave(selected.data, bridge.getViewport?.())
}

function centerMap(): void {
  mindMapBridge(frame.value)?.toCenter()
}

function focusNode(nodeId: string): boolean {
  viewportRead?.abort()
  return mindMapBridge(frame.value)?.focusNode(nodeId) ?? false
}

function updateNodeNote(nodeId: string, text: string): boolean {
  return mindMapBridge(frame.value)?.updateNodeNote(nodeId, text) ?? false
}

function removeNodeNote(nodeId: string): boolean {
  return mindMapBridge(frame.value)?.removeNodeNote(nodeId) ?? false
}

function flushCurrentMap(): void {
  const bridge = mindMapBridge(frame.value)
  const payload = bridge?.getDataString()
  const data = parseMindMapData(payload)
  if (data && !props.map.read_only) queueSave(data, bridge?.getViewport?.())
}

function onPageHide(event: Event) {
  if (event.type === 'pagehide' || document.visibilityState === 'hidden') pollEvents()
}
onMounted(() => {
  if (props.workspace) window.addEventListener('resize', syncInsets)
  window.visualViewport?.addEventListener('resize', updateKeyboard)
  window.visualViewport?.addEventListener('scroll', updateKeyboard)
  window.addEventListener('resize', updateKeyboard)
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onPageHide)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', syncInsets)
  window.visualViewport?.removeEventListener('resize', updateKeyboard)
  window.visualViewport?.removeEventListener('scroll', updateKeyboard)
  window.removeEventListener('resize', updateKeyboard)
  cancelAnimationFrame(layoutFrame)
  window.removeEventListener('pagehide', onPageHide)
  document.removeEventListener('visibilitychange', onPageHide)
  // Drain a final pan or zoom even if the next 150 ms poll hasn't run.
  pollEvents(true)
  viewportRead?.abort()
  flushCurrentMap()
  frame.value?.contentWindow?.removeEventListener('keydown', handleFrameKeydown, true)
  stopPolling()
})

watch(
  () => props.focusNodeId,
  (nodeId) => {
    if (nodeId && ready.value) focusNode(nodeId)
  },
)

defineExpose({ dismissInfo, focusNode, updateNodeNote, removeNodeNote, saveNow, saveBeforeSwitch })
</script>

<template>
  <section class="mindmap-editor" :class="{ 'mindmap-editor--workspace': workspace, 'mobile-map': mobile, 'editing-node': editing }"
    :style="editing ? keyboardStyle : undefined" :aria-label="t('Карта проекта')">
    <header class="mindmap-editor__toolbar">
      <div class="mindmap-editor__status" aria-live="polite">
        <IonSpinner v-if="saving" name="dots" aria-hidden="true" />
        <span>{{ statusMessage }}</span>
        <button
          v-if="workspace && !errorMessage && (map.combined || map.has_empty_completed_stage_map)"
          class="mindmap-editor__info" type="button" :aria-expanded="showInfo"
          :aria-label="t('Информация')" :title="t('Информация')" aria-controls="map-notices"
          @click="showInfo = !showInfo"
        >
          <IonIcon :icon="informationCircleOutline" aria-hidden="true" />
        </button>
      </div>
      <div class="mindmap-editor__actions">
        <input
          v-if="!cloud" ref="fileInput"
          class="mindmap-editor__file-input"
          type="file"
          accept=".xmind,application/zip"
          @change="handleXMindImport"
        />
        <button
          v-if="!cloud"
          class="nf-button nf-button--secondary"
          type="button"
          :disabled="!ready || saving || importing || map.read_only"
          :aria-label="t('Импорт из XMind…')" :title="t('Импорт из XMind…')"
          @click="chooseImportFile"
        >
          <IonIcon v-if="workspace" :icon="documentAttachOutline" aria-hidden="true" />
          <span v-else>{{ t('Импорт из XMind…') }}</span>
        </button>
        <button v-if="!workspace" class="nf-button nf-button--secondary" type="button" :disabled="!ready" @click="centerMap">
          <IonIcon :icon="locateOutline" aria-hidden="true" />
          {{ t('По центру') }}
        </button>
        <button
          class="nf-button"
          type="button"
          :disabled="!ready || saving || map.read_only"
          :aria-label="t('Сохранить карту')" :title="t('Сохранить карту')"
          @click="saveNow"
        >
          <IonIcon :icon="saveOutline" aria-hidden="true" />
          <span>{{ t('Сохранить карту') }}</span>
        </button>
      </div>
    </header>

    <dialog v-if="importSheets.length" ref="importDialog" class="mindmap-editor__import-dialog"
      :aria-label="t('Выберите лист XMind')" @cancel="cancelImport">
      <div class="mindmap-editor__import-card">
        <h2>{{ t('Выберите лист XMind') }}</h2>
        <label>
          {{ t('Лист карты') }}
          <select v-model.number="selectedImportSheet">
            <option v-for="(sheet, index) in importSheets" :key="`${sheet.title}-${index}`" :value="index">
              {{ sheet.title }}
            </option>
          </select>
        </label>
        <div class="mindmap-editor__import-actions">
          <button class="nf-button nf-button--secondary" type="button" @click="cancelImport">{{ t('Отмена') }}</button>
          <button class="nf-button" type="button" @click="applyImport">{{ t('Импортировать') }}</button>
        </div>
      </div>
    </dialog>

    <div v-if="map.combined || map.has_empty_completed_stage_map" v-show="!workspace || showInfo"
      :id="workspace ? 'map-notices' : undefined" class="mindmap-editor__notices">
      <p v-if="map.combined" class="mindmap-editor__notice">
        {{ t(sharedSource ? 'Показана объединённая карта проекта и источников.' : 'Показана объединённая карта проекта и этапов.') }}
      </p>
      <p v-if="map.has_empty_completed_stage_map" class="mindmap-editor__notice">
        {{ t(sharedSource ? 'У завершённого источника нет сохранённой карты; его ветвь доступна только для просмотра.' : 'У завершённого этапа нет сохранённой карты; его ветвь доступна только для просмотра.') }}
      </p>
    </div>
    <p v-if="errorMessage" class="mindmap-editor__error" role="alert">{{ errorMessage }}</p>

    <iframe
      ref="frame"
      class="mindmap-editor__frame"
      :src="editorSource"
      :title="t('Редактор карты')"
      sandbox="allow-scripts allow-same-origin allow-downloads"
      referrerpolicy="no-referrer"
      @load="iframeLoaded"
    />
    <div v-if="showNodeControls" class="node-controls" :class="{ 'node-controls--floating': !mobile }"
      role="group" :aria-label="t('Редактор карты')">
      <button v-for="[action, icon, label, enabled] in nodeButtons" :key="action"
        type="button" :class="action" :title="label" :aria-label="label" :disabled="!enabled"
        @pointerdown.prevent @mousedown.prevent @click="runAction(action)">
        <IonIcon :icon="icon" aria-hidden="true" />
        <span>{{ nodeLabels[locale.language][action] }}</span>
      </button>
    </div>
  </section>
</template>

<style scoped>
.mindmap-editor {
  display: grid;
  min-height: min(70dvh, 54rem);
  overflow: hidden;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
}

.mindmap-editor__toolbar {
  display: flex;
  gap: var(--nf-space-3);
  align-items: center;
  justify-content: space-between;
  padding: var(--nf-space-3) var(--nf-space-4);
  border-bottom: 1px solid var(--nf-color-border);
}

.mindmap-editor__status,
.mindmap-editor__actions {
  display: flex;
  gap: var(--nf-space-2);
  align-items: center;
}

.mindmap-editor__file-input { display: none; }
.mindmap-editor__import-dialog {
  width: min(28rem, calc(100% - 2rem));
  padding: 0;
  border: none;
  border-radius: var(--nf-radius-lg);
  color: var(--nf-color-text);
}
.mindmap-editor__import-dialog::backdrop { background: rgb(0 0 0 / 35%); }
.mindmap-editor__import-card { display: grid; gap: 1rem; width: min(28rem, 100%); padding: 1.25rem; border-radius: var(--nf-radius-lg); background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); }
.mindmap-editor__import-card h2 { margin: 0; font-family: var(--nf-font-serif); }
.mindmap-editor__import-card label { min-width: 0; display: grid; gap: .4rem; font-weight: 700; }
.mindmap-editor__import-card select { width: 100%; min-width: 0; min-height: 2.5rem; padding: .4rem; }
.mindmap-editor__import-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--nf-space-2); }

.mindmap-editor__status {
  color: var(--nf-color-text-muted);
  font-size: 0.85rem;
}

.mindmap-editor__notice,
.mindmap-editor__error {
  margin: 0;
  padding: var(--nf-space-2) var(--nf-space-4);
  font-size: 0.82rem;
}

.mindmap-editor__notice {
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
}

.mindmap-editor__error {
  background: color-mix(in srgb, var(--nf-color-danger) 12%, transparent);
  color: var(--nf-color-danger);
}

.mindmap-editor__frame {
  width: 100%;
  min-height: 36rem;
  border: 0;
  background: var(--nf-color-canvas);
}

@media (max-width: 39.99rem) {
  .mindmap-editor {
    min-height: calc(100dvh - 13rem);
    border-radius: var(--nf-radius-md);
  }

  .mindmap-editor__toolbar {
    align-items: stretch;
    flex-direction: column;
  }

  .mindmap-editor__actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .mindmap-editor__frame {
    min-height: calc(100dvh - 20rem);
  }
}

/* Inline comparison previews retain their own frame and toolbar. */
.mindmap-editor--workspace,
.mindmap-editor--workspace .mindmap-editor__toolbar {
  display: contents;
}

.mindmap-editor--workspace .mindmap-editor__frame {
  position: absolute;
  inset: 0;
  z-index: -1;
  height: 100%;
  min-height: 0;
}

.mindmap-editor--workspace .mindmap-editor__actions,
.mindmap-editor--workspace .mindmap-editor__status,
.mindmap-editor--workspace .mindmap-editor__notices,
.mindmap-editor--workspace .mindmap-editor__error {
  background: var(--nf-color-surface-raised);
  border-radius: var(--nf-radius-lg);
  box-shadow: var(--map-shadow);
}

.mindmap-editor--workspace .mindmap-editor__actions {
  display: flex;
  padding: .25rem;
  gap: .25rem;
}

.mindmap-editor--workspace .mindmap-editor__actions button,
.mindmap-editor__info {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2.75rem;
  height: 2.75rem;
  padding: 0;
  border: none;
  border-radius: var(--nf-radius-md);
  font-size: 1.25rem;
}

.mindmap-editor--workspace .mindmap-editor__actions button span { display: none; }
.mindmap-editor--workspace .mindmap-editor__actions .nf-button--secondary { background: transparent; }
.mindmap-editor__info {
  color: var(--nf-color-primary);
  background: transparent;
  cursor: pointer;
}

.mindmap-editor--workspace .mindmap-editor__actions .nf-button--secondary:hover,
.mindmap-editor__info:hover,
.mindmap-editor__info[aria-expanded=true] {
  background: var(--nf-color-primary-soft);
}

.mindmap-editor--workspace .mindmap-editor__status {
  position: absolute;
  left: var(--map-left);
  bottom: var(--map-bottom);
  min-height: 2.75rem;
  max-width: calc(100% - var(--map-left) - var(--map-right) - 18rem);
  padding: 0 .875rem;
  gap: .25rem;
  font-size: .8125rem;
  line-height: 1.25;
}

.mindmap-editor__status .mindmap-editor__info { margin-right: -.875rem; flex-shrink: 0; }
.mindmap-editor--workspace .mindmap-editor__notices,
.mindmap-editor--workspace .mindmap-editor__error {
  position: absolute;
  left: var(--map-left);
  bottom: calc(var(--map-bottom) + 3.75rem);
  max-width: min(26rem, calc(100% - var(--map-left) - var(--map-right)));
  max-height: 35%;
  overflow: auto;
  padding: .75rem 1rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.mindmap-editor--workspace .mindmap-editor__notice {
  padding: 0;
  background: transparent;
  color: var(--nf-color-text);
}
.mindmap-editor__notice + .mindmap-editor__notice { margin-top: .5rem; }

@media (min-width: 68rem) {
  .mindmap-editor--workspace .mindmap-editor__actions button:has(span) {
    width: auto;
    max-width: 12rem;
    padding: 0 1rem;
  }
  .mindmap-editor--workspace .mindmap-editor__actions button span {
    display: block;
    font-size: .875rem;
    line-height: 1.15;
  }
}

@media (max-width: 23rem) {
  .mindmap-editor--workspace .mindmap-editor__actions .nf-button--secondary {
    position: absolute;
    top: calc(max(var(--map-gap), env(safe-area-inset-top)) + 3.75rem);
    right: var(--map-right);
    width: 3.25rem;
    height: 3.25rem;
    border-radius: var(--nf-radius-lg);
    background: var(--nf-color-surface-raised);
    box-shadow: var(--map-shadow);
  }
}

@media (max-width: 37.49rem) {
  .mindmap-editor--workspace .mindmap-editor__status {
    bottom: calc(var(--map-bottom) + 3.75rem);
    max-width: calc(100% - var(--map-left) - var(--map-right));
  }
  .mindmap-editor--workspace .mindmap-editor__notices,
  .mindmap-editor--workspace .mindmap-editor__error {
    bottom: calc(var(--map-bottom) + 7rem);
  }
}
.mobile-map .mindmap-editor__status {
  top: calc(max(var(--map-gap), env(safe-area-inset-top)) + 3.75rem);
  bottom: auto;
  max-width: calc(100% - var(--map-left) - var(--map-right));
  min-height: 2.25rem;
}
.mobile-map .mindmap-editor__notices,
.mobile-map .mindmap-editor__error {
  top: calc(max(var(--map-gap), env(safe-area-inset-top)) + 6.75rem);
  bottom: auto;
  z-index: 1;
}
.mobile-map:has(.node-controls) .mindmap-editor__frame {
  height: calc(100% - 3.5rem - env(safe-area-inset-bottom));
}
.mobile-map.editing-node {
  display: flex;
  flex-direction: column;
  position: absolute;
  inset-inline: 0;
  z-index: 1;
  min-height: 0;
  border: none;
  border-radius: 0;
  padding-top: env(safe-area-inset-top);
  box-sizing: border-box;
}
.editing-node .mindmap-editor__actions { display: none; }
.editing-node .mindmap-editor__status,
.editing-node .mindmap-editor__frame,
.editing-node .node-controls {
  position: static;
  flex: none;
  max-width: 100%;
  border-radius: 0;
}
.editing-node .mindmap-editor__frame { flex: 1 1 0; z-index: auto; }
.editing-node .mindmap-editor__error,
.editing-node .mindmap-editor__notices { top: 2.75rem; }
.node-controls {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  background: var(--nf-color-surface);
  flex: none;
  display: flex;
  overflow-x: auto;
  touch-action: pan-x;
  padding: 2px max(2px, env(safe-area-inset-right)) max(2px, env(safe-area-inset-bottom)) max(2px, env(safe-area-inset-left));
  border-top: 1px solid var(--nf-color-border);
}

.editing-node .node-controls { padding-bottom: 2px; }
.node-controls button {
  display: grid;
  place-items: center;
  flex: 1 0 44px;
  min-height: 48px;
  padding: 4px 3px;
  gap: 2px;
  background: transparent;
  color: var(--nf-color-primary);
  font-size: 1.3rem;
}
.node-controls span { font-size: .65rem; line-height: 1.15; }
.node-controls .remove { color: var(--nf-color-danger); }
.node-controls .done { background: var(--nf-color-primary-soft); border-radius: .6rem; }
.node-controls button:disabled { opacity: .35; }

.node-controls--floating {
  inset-inline: auto;
  left: 50%;
  bottom: var(--map-edge-bottom);
  transform: translateX(-50%);
  width: max-content;
  max-width: min(32rem, calc(100% - var(--map-left) - var(--map-right)));
  padding: .25rem;
  gap: .125rem;
  border: none;
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface-raised);
  box-shadow: var(--map-shadow);
}
.node-controls--floating button {
  flex: 1 0 auto;
  min-width: 2.75rem;
  min-height: 2.75rem;
  padding: .25rem .4rem;
  border: none;
  border-radius: var(--nf-radius-md);
  cursor: pointer;
  font-size: 1.125rem;
}
.node-controls--floating span { font-size: .7rem; }
.node-controls--floating button:disabled { cursor: default; }
.node-controls--floating button:enabled:hover,
.node-controls--floating button:focus-visible {
  background: var(--nf-color-primary-soft);
}
.node-controls--floating button:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}
.node-controls--floating .remove:enabled:hover {
  background: color-mix(in srgb, var(--nf-color-danger) 12%, transparent);
}
.node-controls--floating :is(.undo, .remove) {
  position: relative;
  margin-left: .5rem;
}
.node-controls--floating :is(.undo, .remove)::before {
  content: '';
  position: absolute;
  left: -.375rem;
  height: 60%;
  border-left: 1px solid var(--nf-color-border);
}
@media (max-width: 34rem) {
  .node-controls--floating span { display: none; }
  .node-controls--floating button { min-width: 2.25rem; }
}
@media (min-width: 70rem) {
  .mindmap-editor--workspace:has(.node-controls--floating) .mindmap-editor__status {
    max-width: calc(50% - var(--map-left) - 17rem);
  }
}
</style>
