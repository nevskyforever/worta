const formatting = new Set([
  'p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'sub', 'sup',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
])
const discarded = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template'])
const blocks = new Set(['p', 'br', 'hr', 'li', 'div', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

// Keep inline runs joined and block boundaries searchable as whitespace.
// On an open editor the same traversal also locates the actual DOM text nodes.
export function noteHtmlText(root: Node, onText?: (node: Text, start: number) => void): string {
  let text = ''
  function visit(node: Node) {
    if (node instanceof Text) {
      if (node.length) onText?.(node, text.length)
      text += node.data
      return
    }
    node.childNodes.forEach(visit)
    if (node instanceof Element && blocks.has(node.localName)) text += '\n'
  }
  root.childNodes.forEach(visit)
  return text
}

function noteLink(element: Element): HTMLAnchorElement | null {
  const href = element.getAttribute('href')?.trim()
  if (!href || href.length > 8192) return null
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol === 'mailto:' ? !url.pathname : !['https:', 'http:'].includes(url.protocol)) return null
  const link = document.createElement('a')
  link.href = url.href
  link.rel = 'noopener noreferrer'
  return link
}

// Parse only in an inert template. Rebuild formatting from scratch, never adopt
// source nodes or their attributes. The sandboxed recovery reader also omits links.
export function safeNoteTemplate(content: string, mode: 'display' | 'editor' = 'display'): HTMLTemplateElement {
  const input = document.createElement('template')
  const output = document.createElement('template')
  input.innerHTML = content
  function copy(node: Node, parent: Node): void {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(node.textContent ?? ''))
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as Element
    const tag = element.localName
    if (discarded.has(tag)) return
    const target = formatting.has(tag) ? document.createElement(tag)
      : tag === 'a' && mode === 'editor' ? noteLink(element) : null
    if (target) parent.appendChild(target)
    for (const child of node.childNodes) copy(child, target ?? parent)
  }
  for (const child of input.content.childNodes) copy(child, output.content)
  return output
}
