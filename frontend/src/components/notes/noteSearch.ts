import { textMatchRange } from '@/search/documentMatch'
import { noteHtmlText } from './noteHtml'

interface Span {
  node: Text | HTMLInputElement
  start: number
  end: number
}

// Find the match in the live content, including text split by formatting.
// Never insert highlight markup into an editable note or its saved HTML.
export async function focusNoteMatch(root: HTMLElement, phrase: string): Promise<void> {
  const spans: Span[] = []
  const body = root.querySelector('.note-content-editor, .note-card__preview')
  let text = body ? noteHtmlText(body, (node, start) => {
    spans.push({ node, start, end: start + node.length })
  }) : ''
  const items = root.querySelectorAll('.checklist-row input[type="text"], .note-card__checklist li > span:last-child')
  for (const item of items) {
    const node = item instanceof HTMLInputElement ? item : item.firstChild
    if (!(node instanceof Text || node instanceof HTMLInputElement)) continue
    text += '\n'
    const start = text.length
    text += node instanceof Text ? node.data : node.value
    spans.push({ node, start, end: text.length })
  }

  const match = textMatchRange(text, phrase)
  if (!match) return
  const first = spans.find(span => match.start < span.end)
  const last = spans.find(span => match.end <= span.end)
  if (!first || !last) return
  const start = match.start - first.start
  // Native selections cannot span separate form controls. In that case
  // reveal the matching portion of the first field.
  if (first.node instanceof HTMLInputElement) {
    first.node.focus({ preventScroll: true })
    first.node.setSelectionRange(start, Math.min(match.end, first.end) - first.start)
    first.node.scrollIntoView?.({ block: 'center' })
    return
  }

  const range = document.createRange()
  range.setStart(first.node, start)
  if (last.node instanceof Text) range.setEnd(last.node, match.end - last.start)
  else if (body) range.setEnd(body, body.childNodes.length)
  else return
  const selection = document.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)

  // A paragraph or plain-text note can be taller than the viewport.
  // Center the selected line itself in the modal, Desktop page or Web page.
  const content = root.closest('ion-content')
  const viewport = await content?.getScrollElement?.() ?? root.closest<HTMLElement>('.app-main')
  if (!viewport || !root.isConnected || !selection?.containsNode(first.node, true)) return
  const rect = range.getBoundingClientRect?.()
  if (rect) viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top + (rect.height - viewport.clientHeight) / 2
}
