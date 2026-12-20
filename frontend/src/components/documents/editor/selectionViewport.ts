import type { EditorView } from '@tiptap/pm/view'

function parentOf(element: HTMLElement): HTMLElement | null {
  if (element.assignedSlot) return element.assignedSlot
  if (element.parentElement) return element.parentElement
  const root = element.getRootNode()
  return root instanceof ShadowRoot && root.host instanceof HTMLElement ? root.host : null
}

// coordsAtPos and getBoundingClientRect already include the content layer's
// zoom. Scroll the actual viewport, outside the scaled, clipped page.
export function scrollSelectionIntoView(view: EditorView, viewport: HTMLElement, inset: number): boolean {
  const { from, to } = view.state.selection
  const height = viewport.clientHeight - inset
  if (height <= 0) return false
  let start, end
  try {
    start = view.coordsAtPos(from, 1)
    end = from === to ? start : view.coordsAtPos(to, -1)
  } catch {
    // The editor can be mounted before the DOM range has a layout.
    return false
  }
  if (start.bottom <= start.top) return false
  let top = start.top
  let bottom = end.bottom - top > height ? start.bottom : end.bottom

  function center(element: HTMLElement, visibleHeight: number, onlyIfClipped: boolean) {
    const edge = element.getBoundingClientRect().top + element.clientTop
    if (onlyIfClipped && top >= edge && bottom <= edge + visibleHeight) return
    const offset = (top + bottom - visibleHeight) / 2 - edge
    if (Math.abs(offset) < 1) return
    const previous = element.scrollTop
    element.scrollTop = Math.max(0, Math.min(element.scrollHeight - element.clientHeight, previous + offset))
    const moved = element.scrollTop - previous
    top -= moved
    bottom -= moved
  }
  center(viewport, height, false)

  // The Web reader can grow with the document. Its enclosing workspace (or
  // Ionic's slotted content on Desktop) can also clip the requested line.
  for (let parent = parentOf(viewport); parent; parent = parentOf(parent)) {
    if (parent.clientHeight && parent.scrollHeight > parent.clientHeight &&
      /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) center(parent, parent.clientHeight, true)
  }
  return true
}
