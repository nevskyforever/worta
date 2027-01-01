<script setup lang="ts">
import { readEditorViewState, writeEditorViewState } from '@/components/documents/editorViewState'
import { documentViewsKey } from './documentViewState'
import { workPositionsKey } from '@/cloud/workPositions'
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import DocumentEditorFrame from '@/components/documents/DocumentEditorFrame.vue'
import { useLocaleStore } from '@/stores/locale'
import { documentGoal } from '@/components/documents/documentGoal'
import { changedTextSymbols, manuscriptText } from '@/core/progress/documentActivity'
import { countTextSymbols } from '@/utils/countTextSymbols'
import { convertProjectUnit } from '@/utils/projectPlanning'
import { UNIT_FACTORS } from '@/core/projects/units'
import type { MaterialEdit } from '@/platform/web/materialAuthor'
import type { Project } from '@/types/api'
import type { TiptapDocument } from '@/types/documents'

const NFDocumentEditor = defineAsyncComponent(() => import('@/components/documents/editor/NFDocumentEditor.vue'))
const props = defineProps<{
  accountId?: string
  versionId?: string
  initial: Extract<MaterialEdit, { kind: 'document' }>
  title: string
  entity: Project
  persist: (edit: MaterialEdit) => Promise<boolean | undefined>
  recorded?: boolean
  recordedText?: string
  exists: boolean
  recordable: boolean
  trackActivity?: boolean
  busy: boolean
  failed: boolean
  retryable?: boolean
}>()
const emit = defineEmits<{ dirty: [value: boolean]; back: []; record: [total: number, editedSymbols?: number] }>()
const locale = useLocaleStore()
const t = locale.translate
const views = inject(documentViewsKey, null)
const positions = inject(workPositionsKey, null)
// The server-authenticated owner is known before mounting. As with the stage
// picker, opaque IDs scope a UI preference and never authorize a read.
const viewKey = JSON.stringify([props.accountId, props.initial.projectId, props.initial.stageId])
const storageKey = props.accountId ? 'worta:editor-view:' + viewKey : null
const previous = views?.get(viewKey) ?? (storageKey ? readEditorViewState(storageKey) : null)
const zoom = ref(previous?.zoom ?? 100)
const typewriter = ref(previous?.typewriterMode ?? false)
const editor = shallowRef<InstanceType<typeof NFDocumentEditor> | null>(null)
const content = ref(props.initial.content as TiptapDocument)
const symbols = computed(() => countTextSymbols(content.value))
const units = computed(() => props.entity.unit === 'author_list'
  ? symbols.value / UNIT_FACTORS.author_list
  : convertProjectUnit(symbols.value, 'symbols', props.entity.unit))
const digits = computed(() => props.entity.unit === 'symbols' ? 0 : 2)
const progress = computed(() => {
  const { goal, unit, total } = props.entity
  return `${locale.formatNumber(units.value, digits.value)} / ${goal === null ? t('Без лимита') : locale.formatNumber(goal, digits.value)} ${locale.formatUnit(unit, goal ?? total)}`
})
const today = computed(() => props.entity.today_goal ?? 0)
const hasDocument = computed(() => props.exists || symbols.value > 0)
// Only explicit progress acknowledgements advance this comparison point.
// If typing continues while recording, keep the newer text for the next entry.
const baseline = shallowRef(props.recordedText ?? manuscriptText(props.initial.content))
const plainText = computed(() => manuscriptText(content.value))
let submitted: string | undefined
watch(() => props.recorded, recorded => {
  if (recorded && submitted !== undefined) {
    baseline.value = submitted
    submitted = undefined
  }
})
const canRecord = computed(() => props.recordable && hasDocument.value && (
  Math.abs(units.value - props.entity.total) >= 0.009 || props.trackActivity && plainText.value !== baseline.value
))
const todayProgress = computed(() => documentGoal(props.entity, hasDocument.value ? units.value : null))
const changed = ref(false)
const saved = ref(false)
let timer: number | undefined
let revision = 0
let editedAt: string
let disposed = false
let pending: { revision: number; edit: MaterialEdit; selection?: number } | undefined
function update(value: TiptapDocument) {
  content.value = value
  revision++
  editedAt = new Date().toISOString()
  saved.value = false
  changed.value = true
  emit('dirty', true)
  window.clearTimeout(timer)
  timer = window.setTimeout(() => void flush(), 700)
}
let waitingForIdle = false
let retryCount = 0
let saving: Promise<boolean> | undefined
// A save that missed its debounce while another writer was busy still needs
// to run. Subsequent attempts reuse the exact same event and revision.
watch(() => props.busy, busy => {
  if (!busy && waitingForIdle && !saving && !disposed) void flush()
})
function resumeSave() {
  if (!disposed && props.retryable && changed.value && pending && !saving) {
    retryCount = 0
    void flush()
  }
}
function flush(): Promise<boolean> {
  // A route change can arrive while a debounced save is awaiting confirmation.
  return saving ??= persistRevision().finally(() => { saving = undefined })
}
// A rejected preflight never left this tab. The next edit may safely
// replace that pending attempt. An ambiguous transport failure may not.
function releaseAttempt(eventId: string) {
  if (pending?.edit.eventId === eventId) pending = undefined
}
defineExpose({ flush, releaseAttempt })
async function persistRevision(): Promise<boolean> {
  if (disposed) return false
  waitingForIdle = props.busy && changed.value
  if (props.busy) return false
  if (!changed.value) return true
  // Retry the exact event first. Edits made while waiting need the next
  // authenticated cursor and event ID before a navigation can complete.
  while (changed.value) {
    window.clearTimeout(timer)
    pending ??= { revision, edit: JSON.parse(JSON.stringify({ ...props.initial, editedAt, content: content.value })),
      selection: editor.value?.getEditor()?.state.selection.head }
    const { revision: submitted, edit, selection } = pending
    const ok = await props.persist(pending.edit)
    await nextTick()
    if (disposed) return false
    if (!ok) {
      if (!pending && submitted !== revision) continue
      if (pending && props.retryable && retryCount < 2 && navigator.onLine !== false) {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          if (props.retryable && pending?.edit === edit) void flush()
        }, ++retryCount * 2000)
      }
      return false
    }
    if (selection && positions?.save && edit.eventId === props.versionId) {
      void positions.save(edit.eventId, { kind: 'document', selection }).catch(() => undefined)
    }
    pending = undefined
    retryCount = 0
    if (revision === submitted) break
  }
  changed.value = false
  saved.value = true
  emit('dirty', false)
  return true
}
async function back() {
  if (await flush()) emit('back')
}
async function record() {
  if (!canRecord.value || !await flush() || !canRecord.value) return
  submitted = plainText.value
  const edited = props.trackActivity ? changedTextSymbols(baseline.value, submitted) : 0
  const delta = Math.abs(units.value - props.entity.total) * UNIT_FACTORS[props.entity.unit]
  if (edited > delta + 1e-9) emit('record', units.value, edited)
  else emit('record', units.value)
}
function handleEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || props.busy || !editor.value?.getScrollContainer()?.getClientRects().length) return
  event.preventDefault()
  void back()
}
function rememberView() {
  const current = editor.value?.getLocalView()
  if (!current) return
  const view = {
    ...(props.versionId && { versionId: props.versionId }),
    ...current,
    zoom: zoom.value, typewriterMode: typewriter.value,
  }
  views?.set(viewKey, view)
  if (storageKey) writeEditorViewState(storageKey, view)
}
onMounted(() => {
  window.addEventListener('online', resumeSave)
  window.addEventListener('keydown', handleEscape, true)
  window.addEventListener('pagehide', rememberView)
})
onBeforeUnmount(() => {
  window.removeEventListener('online', resumeSave)
  window.removeEventListener('keydown', handleEscape, true)
  window.removeEventListener('pagehide', rememberView)
  rememberView()
  disposed = true
  window.clearTimeout(timer)
})
</script>

<template>
  <DocumentEditorFrame @remember-view="rememberView" :stage-id="initial.stageId" :title="title" :project-entity="entity"
    :processing="busy" :can-record-text="!!canRecord"
    :status="busy ? t('Сохраняем…') : failed ? t('Не удалось сохранить изменения.') : recorded ? t('Запись прогресса добавлена.') : saved ? t('Сохранено') : ''"
    :entity-progress-label="progress" :today-goal-completed="todayProgress.completed"
    :today-goal-label="locale.formatNumber(today, digits) + ' ' + locale.formatUnit(entity.unit, today)"
    :today-goal-progress-percent="todayProgress.percent" :zoom="zoom" :typewriter-mode="typewriter"
    @zoom="zoom = Math.min(500, Math.max(70, $event))" @toggle="typewriter = !typewriter"
    @back="back" @record="record" @keydown.ctrl.s.prevent="flush" @keydown.meta.s.prevent="flush">
    <template #actions>
      <button v-if="failed && changed" class="nf-button" type="button" @click="flush">{{ t('Повторить') }}</button>
    </template>
    <NFDocumentEditor ref="editor" cloud :language="locale.language" class="document-editor-view__custom-editor" :initial-content="content"
      :search-scope="initial" :initial-view="previous"
      :resume-version="versionId !== previous?.versionId ? versionId : undefined"
      :translate="t" :zoom="zoom" :typewriter-mode="typewriter" @update="update" />
  </DocumentEditorFrame>
</template>
