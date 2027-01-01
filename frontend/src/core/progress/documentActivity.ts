/** Keep the same plain Unicode text and replacement rule as documents.rs.
 * Formatting, block boundaries and document metadata are not edits. */
export function manuscriptText(document: unknown): string {
  const parts: string[] = []
  function append(item: unknown) {
    if (!item || typeof item !== 'object') return
    const node = item as { text?: unknown; content?: unknown }
    if (typeof node.text === 'string') parts.push(node.text)
    if (Array.isArray(node.content)) node.content.forEach(append)
  }
  append(document)
  return parts.join('')
}

export function changedTextSymbols(before: string, after: string): number {
  if (before === after) return 0
  const a = Array.from(before)
  const b = Array.from(after)
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && start < endB && a[start] === b[start]) start++
  while (start < endA && start < endB && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  let left = 0, right = 0
  for (let i = 0; i < Math.min(endA, endB) - start; i++) {
    if (a[start + i] === b[start + i]) left++
    if (a[endA - i - 1] === b[endB - i - 1]) right++
  }
  return Math.max(endA, endB) - start - Math.max(left, right)
}
