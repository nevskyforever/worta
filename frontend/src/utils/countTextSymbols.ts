export function countTextSymbols(value: unknown): number {
  if (!value || typeof value !== 'object') return 0
  const node = value as { text?: unknown; content?: unknown }
  return (typeof node.text === 'string' ? Array.from(node.text).length : 0)
    + (Array.isArray(node.content) ? node.content.reduce((total, child) => total + countTextSymbols(child), 0) : 0)
}
