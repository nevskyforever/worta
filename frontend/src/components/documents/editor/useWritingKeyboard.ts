import { nextTick, onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import type { Editor } from '@tiptap/core'

export function useWritingKeyboard(editor: Ref<Editor | undefined>, viewport: Ref<HTMLElement | null>) {
  const bottom = ref<number | null>(null)
  const inset = ref(0)
  const visual = window.visualViewport
  let restingHeight = window.innerHeight
  let frame = 0
  let width = window.innerWidth

  function update() {
    if (!editor.value || editor.value.isDestroyed) return
    // Rotation changes the layout viewport even with the keyboard closed.
    if (width !== window.innerWidth) {
      width = window.innerWidth
      restingHeight = window.innerHeight
    }
    const height = visual?.height ?? window.innerHeight
    const focused = editor.value.view.hasFocus() || document.activeElement?.closest('.writing-keyboard')
    const open = focused && Math.max(restingHeight, window.innerHeight) - height > 100
      && (visual?.scale ?? 1) === 1
    if (!focused && height >= window.innerHeight - 100) restingHeight = window.innerHeight
    bottom.value = open ? Math.max(0, window.innerHeight - height - (visual?.offsetTop ?? 0)) : null
    const container = viewport.value
    if (!open || !container) {
      inset.value = 0
      return
    }
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const instance = editor.value
      if (bottom.value === null || !instance || instance.isDestroyed) return
      const limit = window.innerHeight - bottom.value - 54
      inset.value = Math.max(0, container.getBoundingClientRect().bottom - limit)
      // Wait until the extra scroll space is available at the end of the document.
      void nextTick(() => {
        if (instance.isDestroyed || bottom.value === null) return
        const caret = instance.view.coordsAtPos(instance.state.selection.head)
        if (caret.bottom > limit) container.scrollTop += caret.bottom - limit
      })
    })
  }
  const events = [
    [window, 'resize'], [visual, 'resize'], [visual, 'scroll'],
    [document, 'focusin'], [document, 'focusout'],
  ] as const
  function schedule() { queueMicrotask(update) }
  onMounted(() => {
    if (!navigator.maxTouchPoints && !window.matchMedia?.('(pointer: coarse)').matches) return
    for (const [target, event] of events) target?.addEventListener(event, schedule)
    editor.value?.on('transaction', schedule)
  })
  onBeforeUnmount(() => {
    for (const [target, event] of events) target?.removeEventListener(event, schedule)
    editor.value?.off('transaction', schedule)
    cancelAnimationFrame(frame)
  })
  return { bottom, inset }
}
