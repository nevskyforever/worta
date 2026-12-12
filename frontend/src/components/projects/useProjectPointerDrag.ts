import { ref } from 'vue'

export function useProjectPointerDrag(
  drop: (id: string, folder: string | null, target?: string) => void,
) {
  const pointerProjectDrag = ref<{
    projectId: string
    pointerId: number
    startX: number
    startY: number
    clientY: number
    active: boolean
  } | null>(null)
  let pointerAutoScrollFrame: number | undefined
  let contentElement: HTMLElement | null = null
  function clearProjectPointerDrag(): void {
    if (pointerAutoScrollFrame !== undefined) {
      window.cancelAnimationFrame(pointerAutoScrollFrame)
      pointerAutoScrollFrame = undefined
    }
    contentElement = null
    pointerProjectDrag.value = null
    window.removeEventListener('pointermove', moveProjectPointer)
    window.removeEventListener('pointerup', finishProjectPointer)
    window.removeEventListener('pointercancel', finishProjectPointer)
  }

  function scrollWhileDraggingProject(): void {
    const drag = pointerProjectDrag.value
    if (!drag?.active) {
      pointerAutoScrollFrame = undefined
      return
    }
    const edgeSize = 96
    let distance = 0
    if (drag.clientY < edgeSize) distance = drag.clientY - edgeSize
    if (drag.clientY > window.innerHeight - edgeSize) distance = drag.clientY - (window.innerHeight - edgeSize)
    if (distance) {
      const scrollElement = contentElement?.shadowRoot?.querySelector<HTMLElement>('.inner-scroll')
        ?? document.scrollingElement
      scrollElement?.scrollBy(0, Math.round(distance / edgeSize * 18))
    }
    pointerAutoScrollFrame = window.requestAnimationFrame(scrollWhileDraggingProject)
  }

  function startPointerAutoScroll(): void {
    if (pointerAutoScrollFrame === undefined) {
      pointerAutoScrollFrame = window.requestAnimationFrame(scrollWhileDraggingProject)
    }
  }

  function moveProjectPointer(event: PointerEvent): void {
    const drag = pointerProjectDrag.value
    if (!drag || event.pointerId !== drag.pointerId) return
    drag.clientY = event.clientY
    if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 8) return
    drag.active = true
    startPointerAutoScroll()
    event.preventDefault()
  }

  function finishProjectPointer(event: PointerEvent): void {
    const drag = pointerProjectDrag.value
    if (!drag || event.pointerId !== drag.pointerId) return
    clearProjectPointerDrag()
    if (!drag.active || event.type === 'pointercancel') return
    const target = document.elementFromPoint(event.clientX, event.clientY)
    const folder = target?.closest<HTMLElement>('[data-folder-id]')
    if (!folder) return
    const suppressClick = (click: MouseEvent) => {
      click.preventDefault()
      click.stopImmediatePropagation()
    }
    window.addEventListener('click', suppressClick, { capture: true, once: true })
    window.setTimeout(() => window.removeEventListener('click', suppressClick, true), 0)
    drop(drag.projectId, folder.dataset.folderId || null, target?.closest<HTMLElement>('[data-project-id]')?.dataset.projectId)
  }

  function start(event: PointerEvent, projectId: string) {
    if (event.button !== 0 || pointerProjectDrag.value) return
    contentElement = (event.currentTarget as HTMLElement)?.closest('ion-content')
    pointerProjectDrag.value = {
      projectId,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      clientY: event.clientY,
      active: false,
    }
    window.addEventListener('pointermove', moveProjectPointer, { passive: false })
    window.addEventListener('pointerup', finishProjectPointer)
    window.addEventListener('pointercancel', finishProjectPointer)
  }

  return { start, clearProjectPointerDrag }
}
