<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import type { Editor } from '@tiptap/core'
import type { TiptapDocument } from '@/types/documents'
import { createDocumentEditorExtensions } from './editorExtensions'
import type { SupportedLanguage } from '@/types/api'
import { documentMatch } from '@/search/documentMatch'
import { searchResourceKey } from '@/search/navigation'
import { workPositionsKey } from '@/cloud/workPositions'
import { localPosition, receivedPosition } from '@/cloud/desktopWorkPositions'
import { useWritingKeyboard } from './useWritingKeyboard'
import NFEditorToolbar from './NFEditorToolbar.vue'
import { calculateEditorPageGeometry, TYPEWRITER_RATIO } from './editorGeometry'
import { scrollSelectionIntoView } from './selectionViewport'
import type { EditorViewState } from '../editorViewState'

const props = defineProps<{
  initialContent: TiptapDocument
  translate?: (source: string) => string
  zoom?: number
  typewriterMode?: boolean
  readOnly?: boolean
  cloud?: boolean
  language?: SupportedLanguage
  searchScope?: { projectId: string; stageId?: string | null }
  initialView?: Pick<EditorViewState, 'selection' | 'scrollTop'> | null
  resumeVersion?: string
}>()
const emit = defineEmits<{
  update: [content: TiptapDocument]
  ready: [editor: Editor]
  searchMatch: []
  resume: []
}>()
const viewport = ref<HTMLElement | null>(null)
const contentLayer = ref<HTMLElement | null>(null)
const viewportWidth = ref(0)
const viewportHeight = ref(0)
const viewportPaddingX = ref(0)
const viewportPaddingY = ref(0)
const contentHeight = ref(1)
const trackingStarted = ref(false)
let layoutFrame: number | undefined
let resizeObserver: ResizeObserver | undefined
let trackingFrame: number | undefined
let pendingReveal: { schedule: () => void; cancel: () => void } | undefined

const geometry = computed(() => calculateEditorPageGeometry({
  viewportWidth: viewportWidth.value,
  viewportHeight: viewportHeight.value,
  viewportPaddingX: viewportPaddingX.value,
  viewportPaddingY: viewportPaddingY.value,
  contentHeight: contentHeight.value,
  zoom: props.zoom ?? 100,
  typewriterMode: props.typewriterMode ?? false,
}))
const pageStyle = computed(() => ({
  width: `${geometry.value.pageWidth}px`,
  height: `${geometry.value.pageHeight}px`,
}))
const contentLayerStyle = computed(() => ({
  left: `${geometry.value.contentLeft}px`,
  top: `${geometry.value.contentTop}px`,
  width: `${geometry.value.contentLayoutWidth}px`,
  transform: `scale(${geometry.value.scale})`,
}))

const editor = useEditor({
  content: props.initialContent,
  editable: !props.readOnly,
  extensions: createDocumentEditorExtensions(props.readOnly, props.cloud),
  editorProps: {
    attributes: {
      class: 'nf-editor-content',
      'aria-label': props.translate?.('Текст документа') ?? 'Текст документа',
      ...(props.readOnly ? { role: 'document', tabindex: '0' } : {}),
    },
  },
  onCreate: ({ editor }) => emit('ready', editor),
  onUpdate: ({ editor }) => {
    if (!props.readOnly) emit('update', editor.getJSON() as TiptapDocument)
    void nextTick(() => {
      updateLayoutMetrics()
      trackTypewriterCaret(false)
    })
  },
})

const resource = inject(searchResourceKey, null)
const positions = inject(workPositionsKey, null)
const resume = new AbortController()
async function restoreWorkPosition() {
  const { resumeVersion: id, searchScope: scope } = props
  const instance = editor.value
  if (!id || !instance || !scope || resume.signal.aborted) return
  const doc = instance.state.doc
  // A slow response must yield to navigation or new work in this window.
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(event, () => resume.abort(), { capture: true, passive: true, signal: resume.signal })
  }
  try {
    const slot = { kind: 'document' as const, project_id: scope.projectId, stage_id: scope.stageId ?? null }
    let position = null
    if (!props.cloud) {
      // The desktop draft can already be ahead of its acknowledged version.
      position = await localPosition(slot, props.initialContent, id)
      // An ACK can advance the event ID without changing our local draft.
      // Keep navigation made after saving that exact draft on this device.
      if (position && props.initialView) return
      position ??= receivedPosition(slot, id)
    }
    if (!position && !resume.signal.aborted && positions?.connected?.(scope.projectId) !== false)
      position = await positions?.load(id, resume.signal)
    if (resume.signal.aborted || props.resumeVersion !== id || instance.isDestroyed || instance.state.doc !== doc
      || position?.kind !== 'document' || position.selection > doc.content.size) return
    emit('resume')
    instance.commands.setTextSelection(position.selection)
    revealSelection()
  } catch { /* Older servers and offline Desktop keep their local view. */ }
  finally { resume.abort() }
}

if (resource) watch([resource.focus, editor], ([target, instance]) => {
  const scope = props.searchScope
  if (!instance || !scope || target?.kind !== 'document' || !target.matchedText
    || target.projectId !== scope.projectId || (target.stageId ?? null) !== (scope.stageId ?? null)) return
  resource.focus.value = null
  const selection = documentMatch(instance.state.doc, target.matchedText, target.matchedOffset)
  if (!selection) return
  resume.abort()
  emit('searchMatch')
  // Keep the active end at the start of a search hit. Reopening the text
  // should return to the match, not the character following it.
  instance.commands.setTextSelection({ from: selection.to, to: selection.from })
  revealSelection(true)
}, { flush: 'post' })

function updateLayoutMetrics(): void {
  const container = viewport.value
  if (container) {
    const styles = getComputedStyle(container)
    viewportWidth.value = container.clientWidth
    viewportHeight.value = container.clientHeight
    viewportPaddingX.value = Number.parseFloat(styles.paddingLeft || '0')
    viewportPaddingY.value = Number.parseFloat(styles.paddingTop || '0')
  }
  if (contentLayer.value) contentHeight.value = Math.max(1, contentLayer.value.scrollHeight)
}

const { bottom, inset } = props.cloud && !props.readOnly
  ? useWritingKeyboard(editor, viewport)
  : { bottom: ref(null), inset: ref(0) }

// A saved scroll offset can be larger than the first layout of a long text.
// Retry as the page grows, but always give priority to a new search, remote
// resume or user gesture. Keep the requested offset if closed before layout.
let restoringScroll: (() => number | undefined) | undefined
function restoreLocalView(): void {
  const instance = editor.value
  const saved = props.initialView
  if (!saved || !instance || instance.isDestroyed || resume.signal.aborted) return
  instance.commands.setTextSelection(Math.min(saved.selection, instance.state.doc.content.size))
  instance.view.focus()
  revealSelection(false, saved.scrollTop)
}

function revealSelection(focus = false, scrollTop?: number): void {
  pendingReveal?.cancel()
  const instance = editor.value
  const container = viewport.value
  if (!instance || !container || instance.isDestroyed) return
  const { selection, doc } = instance.state
  if (scrollTop !== undefined) restoringScroll = () =>
    instance.state.doc === doc && instance.state.selection.eq(selection) ? scrollTop : undefined
  const listeners = new AbortController()
  let frame: number | undefined
  let attempts = 0
  const cancel = () => {
    listeners.abort()
    restoringScroll = undefined
    window.clearTimeout(timeout)
    if (frame !== undefined) window.cancelAnimationFrame(frame)
    pendingReveal = undefined
  }
  const schedule = () => {
    if (frame !== undefined || listeners.signal.aborted) return
    frame = window.requestAnimationFrame(() => {
      frame = undefined
      if (instance.isDestroyed || instance.state.doc !== doc
        || !instance.state.selection.eq(selection)) return cancel()
      if (scrollTop !== undefined) {
        container.scrollTop = scrollTop
        if (Math.abs(container.scrollTop - scrollTop) < 1) restoringScroll = undefined
        if (++attempts < 3 || (restoringScroll !== undefined && attempts < 12)) schedule()
        return
      }
      if (!instance.view.dom.isConnected) return cancel()
      if (focus && container.clientHeight > 0) {
        instance.view.focus()
        focus = false
      }
      const ready = scrollSelectionIntoView(instance.view, container, inset.value)
      attempts++
      if (attempts < 3 || (!ready && attempts < 12)) schedule()
    })
  }
  // Correct late page sizing and restored scroll offsets, but yield immediately
  // to a new selection, typing or intentional scrolling.
  const timeout = window.setTimeout(cancel, 800)
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(event, cancel, { capture: true, passive: true, signal: listeners.signal })
  }
  container.addEventListener('scroll', schedule, { passive: true, signal: listeners.signal })
  pendingReveal = { schedule, cancel }
  updateLayoutMetrics()
  schedule()
}

function caretOffsetFromTarget(): number | null {
  const instance = editor.value
  const container = viewport.value
  if (!instance || !container) return null
  try {
    const coords = instance.view.coordsAtPos(instance.state.selection.from)
    const caretCenter = (coords.top + coords.bottom) / 2
    const target = container.getBoundingClientRect().top + container.clientHeight * TYPEWRITER_RATIO
    return caretCenter - target
  } catch {
    return null
  }
}

function trackTypewriterCaret(activation: boolean): void {
  if (!props.typewriterMode || !viewport.value) return
  const offset = caretOffsetFromTarget()
  if (offset === null) return
  if (activation) trackingStarted.value = offset >= -2
  if (!trackingStarted.value && offset < -2) return
  trackingStarted.value = true
  viewport.value.scrollTop += offset
}

function scheduleTypewriterPositioning(activation = !trackingStarted.value): void {
  if (trackingFrame !== undefined) window.cancelAnimationFrame(trackingFrame)
  void nextTick(() => {
    updateLayoutMetrics()
    trackingFrame = window.requestAnimationFrame(() => {
      trackingFrame = undefined
      trackTypewriterCaret(activation)
    })
  })
}

watch(() => props.typewriterMode, (enabled) => {
  trackingStarted.value = false
  if (enabled) scheduleTypewriterPositioning(true)
})
watch(() => props.zoom, () => {
  void nextTick(() => {
    updateLayoutMetrics()
    if (props.typewriterMode) scheduleTypewriterPositioning()
  })
})

onMounted(() => {
  void nextTick(() => {
    restoreLocalView()
    void restoreWorkPosition()
    updateLayoutMetrics()
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (layoutFrame !== undefined) return
        layoutFrame = window.requestAnimationFrame(() => {
          layoutFrame = undefined
          updateLayoutMetrics()
          pendingReveal?.schedule()
          if (props.typewriterMode) scheduleTypewriterPositioning()
        })
      })
      if (viewport.value) resizeObserver.observe(viewport.value)
      if (contentLayer.value) resizeObserver.observe(contentLayer.value)
    }
    if (props.typewriterMode) scheduleTypewriterPositioning(true)
  })
})
onBeforeUnmount(() => {
  resume.abort()
  pendingReveal?.cancel()
  resizeObserver?.disconnect()
  if (layoutFrame !== undefined) window.cancelAnimationFrame(layoutFrame)
  if (trackingFrame !== undefined) window.cancelAnimationFrame(trackingFrame)
})

function getEditor(): Editor | null {
  return editor.value ?? null
}

function getScrollContainer(): HTMLElement | null {
  return viewport.value
}

function focus(): void {
  editor.value?.commands.focus()
}

function getJSON(): TiptapDocument {
  return (editor.value?.getJSON() ?? props.initialContent) as TiptapDocument
}

function setContent(content: TiptapDocument | string, emitUpdate = false): void {
  editor.value?.commands.setContent(content, { emitUpdate })
}

function getLocalView() {
  const instance = editor.value
  if (!instance || instance.isDestroyed || !viewport.value) return null
  return { selection: instance.state.selection.head, scrollTop: restoringScroll?.() ?? viewport.value.scrollTop }
}

function getSelection(): number | null {
  return editor.value?.state.selection.from ?? null
}

async function setSelection(position: number): Promise<void> {
  if (!editor.value) return
  editor.value.commands.setTextSelection(Math.min(position, editor.value.state.doc.content.size))
  await nextTick()
}

defineExpose({ focus, getLocalView, restoreLocalView, getEditor, getJSON, getScrollContainer, getSelection, revealSelection, setContent, setSelection })
</script>

<template>
  <section class="nf-document-editor">
    <Teleport v-if="editor && !readOnly" to="body" :disabled="bottom === null">
      <NFEditorToolbar :editor="editor" :translate="translate" :language="language" :bottom="bottom" />
    </Teleport>
    <div ref="viewport" class="nf-document-editor__viewport"
      :style="inset ? { paddingBottom: inset + 'px', scrollPaddingBottom: inset + 'px' } : undefined">
      <div class="nf-document-editor__page" :style="pageStyle" @click.self="cloud && !readOnly && editor?.commands.focus('end')">
        <div ref="contentLayer" class="nf-document-editor__content-layer" :style="contentLayerStyle">
          <EditorContent v-if="editor" :editor="editor" class="nf-document-editor__content" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.nf-document-editor {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  flex: 1;
  background: var(--nf-color-canvas);
}

.nf-document-editor__viewport {
  box-sizing: border-box;
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
  padding: var(--nf-space-5);
  overflow: auto;
  scrollbar-gutter: stable;
}

.nf-document-editor__page {
  position: relative;
  box-sizing: border-box;
  margin: 0 auto;
  overflow: hidden;
  color: var(--nf-color-text);
  background: color-mix(in srgb, var(--nf-color-surface) 82%, white);
  box-shadow: var(--nf-shadow-card);
}

.nf-document-editor__content-layer {
  position: absolute;
  transform-origin: top left;
}

.nf-document-editor__content :deep(.nf-editor-content) {
  box-sizing: border-box;
  width: 100%;
  min-height: 0;
  color: inherit;
  font-family: Arial, sans-serif;
  font-size: 12pt;
  line-height: 1.5;
  background: transparent;
  outline: none;
  white-space: pre-wrap;
}

.nf-document-editor__content :deep(.nf-editor-content > :first-child) { margin-top: 0; }
.nf-document-editor__content :deep(.nf-editor-content > :last-child) { margin-bottom: 0; }

@media (max-width: 44rem) {
  .nf-document-editor__viewport { padding: var(--nf-space-2); }
  .nf-document-editor__page {
    box-shadow: none;
  }
}
</style>
