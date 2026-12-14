<script setup lang="ts">
import { readEditorViewState, writeEditorViewState } from '@/components/documents/editorViewState'
import { documentViewsKey } from './documentViewState'
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { PortableDocument } from '@/cloud/documentCodec'
import CloudDocumentPreview from './CloudDocumentPreview.vue'
import DocumentEditorFrame from '@/components/documents/DocumentEditorFrame.vue'
import { useLocaleStore } from '@/stores/locale'
import { documentGoal } from '@/components/documents/documentGoal'
import { countTextSymbols } from '@/utils/countTextSymbols'
import { convertProjectUnit } from '@/utils/projectPlanning'
import { UNIT_FACTORS } from '@/core/projects/units'
import type { MaterialEdit } from '@/platform/web/materialAuthor'
import type { Project } from '@/types/api'
import type { TiptapDocument } from '@/types/documents'

const NFDocumentEditor = defineAsyncComponent(() => import('@/components/documents/editor/NFDocumentEditor.vue'))
const props = defineProps<{
  remote?: PortableDocument
  acceptHead?: (keepDraft: boolean) => boolean
  accountId?: string
  initial: Extract<MaterialEdit, { kind: 'document' }>
  title: string
  entity: Project
  persist: (edit: MaterialEdit) => Promise<boolean | undefined>
  recorded?: boolean
  exists: boolean
  recordable: boolean
  busy: boolean
  failed: boolean
}>()
const emit = defineEmits<{ dirty: [value: boolean]; back: []; record: [total: number] }>()
const locale = useLocaleStore()
const t = locale.translate
const views = inject(documentViewsKey, null)
// The server-authenticated owner is known before mounting. As with the stage
// picker, opaque IDs scope a UI preference and never authorize a read.
const viewKey = JSON.stringify([props.accountId, props.initial.projectId, props.initial.stageId])
const storageKey = props.accountId ? 'worta:editor-view:' + viewKey : null
const previous = views?.get(viewKey) ?? (storageKey ? readEditorViewState(storageKey) : null)
const zoom = ref(previous?.zoom ?? 100)
const typewriter = ref(previous?.typewriterMode ?? false)
const editor = shallowRef<InstanceType<typeof NFDocumentEditor> | null>(null)
if (previous) watch(() => editor.value?.getEditor() ?? null, async instance => {
  if (!instance) return
  await nextTick()
  if (disposed) return
  await editor.value?.setSelection(previous.selection)
  // Tiptap commands.focus() defers focus to the next frame and can steal it
  // back from the toolbar when the user has already pressed Shift+Tab.
  if (disposed || instance.isDestroyed) return
  instance.view.focus()
  // The scaled page grows after the editor's ResizeObserver measures the text.
  // Wait for that layout before assigning scrollTop, which otherwise clamps to zero.
  const restore = (remaining: number) => {
    const viewport = editor.value?.getScrollContainer()
    if (disposed || !viewport || instance.isDestroyed || revision !== 0) return
    if (remaining > 0 && viewport.scrollHeight - viewport.clientHeight < previous.scrollTop) {
      requestAnimationFrame(() => restore(remaining - 1))
      return
    }
    viewport.scrollTop = previous.scrollTop
  }
  requestAnimationFrame(() => requestAnimationFrame(() => restore(8)))
}, { flush: 'post', once: true })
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
const todayProgress = computed(() => documentGoal(props.entity, hasDocument.value ? units.value : null))
const changed = ref(false)
const saved = ref(false)
let timer: number | undefined
let revision = 0
let disposed = false
let pending: { revision: number; edit: MaterialEdit } | undefined
function update(value: TiptapDocument) {
  content.value = value
  revision++
  saved.value = false
  changed.value = true
  emit('dirty', true)
  window.clearTimeout(timer)
  timer = window.setTimeout(() => void flush(), 700)
}
async function chooseDocument(keepDraft: boolean) {
  if (disposed || props.busy || !props.remote || !props.acceptHead?.(keepDraft)) return
  window.clearTimeout(timer)
  pending = undefined
  if (!keepDraft) return
  await nextTick()
  if (!disposed) await flush()
}
let saving: Promise<boolean> | undefined
function flush(): Promise<boolean> {
  // A route change can arrive while a debounced save is awaiting confirmation.
  return saving ??= persistRevision().finally(() => { saving = undefined })
}
defineExpose({ flush })
async function persistRevision(): Promise<boolean> {
  if (disposed || props.busy || props.remote) return false
  if (!changed.value) return true
  // Retry the exact event first. Edits made while waiting need the next
  // authenticated cursor and event ID before a navigation can complete.
  while (changed.value) {
    window.clearTimeout(timer)
    pending ??= { revision, edit: JSON.parse(JSON.stringify({ ...props.initial, content: content.value })) }
    const submitted = pending.revision
    const ok = await props.persist(pending.edit)
    await nextTick()
    if (!ok || disposed) return false
    pending = undefined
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
  if (await flush()) emit('record', units.value)
}
function handleEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || props.busy || !editor.value?.getScrollContainer()?.getClientRects().length) return
  event.preventDefault()
  void back()
}
function rememberView() {
  const selection = editor.value?.getSelection()
  if (selection == null) return
  const view = {
    selection, scrollTop: editor.value?.getScrollContainer()?.scrollTop ?? 0,
    zoom: zoom.value, typewriterMode: typewriter.value,
  }
  views?.set(viewKey, view)
  if (storageKey) writeEditorViewState(storageKey, view)
}
onMounted(() => {
  window.addEventListener('keydown', handleEscape, true)
  window.addEventListener('pagehide', rememberView)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleEscape, true)
  window.removeEventListener('pagehide', rememberView)
  rememberView()
  disposed = true
  window.clearTimeout(timer)
})
</script>

<template>
  <DocumentEditorFrame @remember-view="rememberView" :stage-id="initial.stageId" :title="title" :project-entity="entity"
    :processing="busy" :can-record-text="!remote && recordable && hasDocument && Math.abs(units - entity.total) >= 0.009"
    :status="busy ? t('Сохраняем…') : failed ? t('Не удалось сохранить изменения.') : recorded ? t('Запись прогресса добавлена.') : saved ? t('Сохранено') : ''"
    :entity-progress-label="progress" :today-goal-completed="todayProgress.completed"
    :today-goal-label="locale.formatNumber(today, digits) + ' ' + locale.formatUnit(entity.unit, today)"
    :today-goal-progress-percent="todayProgress.percent" :zoom="zoom" :typewriter-mode="typewriter"
    @zoom="zoom = Math.min(500, Math.max(70, $event))" @toggle="typewriter = !typewriter"
    @back="back" @record="record" @keydown.ctrl.s.prevent="flush" @keydown.meta.s.prevent="flush">
    <template #binding>
      <section v-if="remote" role="alert" class="document-conflict">
        <strong>{{ t('Есть конфликт изменений') }}</strong>
        <details>
          <summary>{{ t('Сохранённая версия') }} — {{ remote.title }}</summary>
          <CloudDocumentPreview class="document-conflict__preview" :document="remote" />
        </details>
        <button type="button" class="nf-button nf-button--secondary" :disabled="busy" @click="chooseDocument(false)">{{ t('Использовать эту версию') }}</button>
        <button type="button" class="nf-button" :disabled="busy" @click="chooseDocument(true)">{{ t('Оставить версию этого устройства') }}</button>
      </section>
    </template>
    <template #actions>
      <button v-if="failed && changed && !remote" class="nf-button" type="button" @click="flush">{{ t('Повторить') }}</button>
    </template>
    <NFDocumentEditor ref="editor" cloud :language="locale.language" class="document-editor-view__custom-editor" :initial-content="content"
      :translate="t" :zoom="zoom" :typewriter-mode="typewriter" @update="update" />
  </DocumentEditorFrame>
</template>

<style scoped>
.document-conflict { padding: var(--nf-space-3); border: 1px solid var(--nf-color-primary); border-radius: var(--nf-radius-sm); overflow-wrap: anywhere; }
.document-conflict details { margin-block: var(--nf-space-2); }
.document-conflict summary { cursor: pointer; }
.document-conflict__preview { max-height: 25dvh; overflow: auto; }
.document-conflict button { margin: var(--nf-space-1); }
</style>
