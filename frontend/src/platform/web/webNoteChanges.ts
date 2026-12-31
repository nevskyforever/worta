import type { NoteSyncRecord } from '@/cloud/noteSyncCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { MaterialEdit } from './materialAuthor'
import { mergeSequence, mergeText } from './materialChanges'

type NoteEdit = Extract<MaterialEdit, { kind: 'note' }>
type Item = NoteSyncRecord['checklist'][number]

// The same editor vocabulary as content_note_writer/merge/html.rs. Treat a
// complete tag, link or entity as one atom. Never parse a draft in a live DOM.
const tags = new Set('p div span strong b em i u s strike sub sup ul ol li blockquote pre code h1 h2 h3 h4 h5 h6'.split(' '))
const blocks = new Set('p div ul ol blockquote pre h1 h2 h3 h4 h5 h6'.split(' '))
const entities = new Set('amp lt gt nbsp quot apos #39'.split(' '))

function htmlTokens(input: string, budget: { left: number }): string[] | null {
  const tokens: string[] = [], stack: string[] = []
  for (let i = 0; i < input.length;) {
    if (--budget.left < 0) return null
    let end: number
    if (input[i] === '<') {
      end = input.indexOf('>', i) + 1
      if (!end) return null
      const tag = input.slice(i + 1, end - 1)
      if (tag.startsWith('/')) {
        if (stack.pop() !== tag.slice(1)) return null
      } else if (tag === 'hr' && stack.includes('p')) return null
      else if (tag !== 'br' && tag !== 'hr') {
        const name = /^a href="(?:https?:\/\/|mailto:)[^"<>]*" rel="noopener noreferrer"$/.test(tag)
          && ![...tag].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ? 'a' : tag
        if (name === 'a' ? tag === 'a' || stack.includes('a') : !tags.has(name)) return null
        if (stack.length >= 128 || (name === 'li' && !['ul', 'ol'].includes(stack.at(-1) ?? ''))
          || (blocks.has(name) && stack.includes('p'))) return null
        stack.push(name)
      }
    } else if (input[i] === '&') {
      end = input.indexOf(';', i) + 1
      if (!end || !entities.has(input.slice(i + 1, end - 1))) return null
    } else end = i + (input.codePointAt(i)! > 0xffff ? 2 : 1)
    tokens.push(input.slice(i, end))
    i = end
  }
  return stack.length ? null : tokens
}

function mergeHtml(base: string, versions: string[]): string | null {
  const budget = { left: 1_048_576 }
  const initial = htmlTokens(base, budget)
  if (!initial) return null
  const inputs: string[][] = []
  for (const version of versions) {
    const tokens = htmlTokens(version, budget)
    if (!tokens) return null
    inputs.push(tokens)
  }
  const merged = mergeSequence(initial, inputs)
  if (!merged) return null
  const value = merged.join(''), checked = htmlTokens(value, { left: merged.length })
  return checked?.length === merged.length && checked.every((t, i) => t === merged[i]) ? value : null
}

// The common ancestor tells a deletion apart from an independent addition.
function members(base: string[], versions: string[][]): string[] | null {
  const initial = new Set(base), keep = new Set(base)
  if (initial.size !== base.length) return null
  for (const version of versions) {
    const ids = new Set(version)
    if (ids.size !== version.length) return null
    for (const id of keep) if (!ids.has(id)) keep.delete(id)
  }
  const order = mergeSequence(base, versions)
  if (!order) return null
  return Array.from(new Set([...order, ...versions.flat()])).filter(id => !initial.has(id) || keep.has(id))
}

export function mergeNoteChanges(before: NoteSyncRecord, current: NoteSyncRecord, edit: NoteEdit, remoteAt: string): boolean {
  if (!edit.editedAt || edit.create || edit.remove || before.id !== edit.noteId || current.id !== edit.noteId
    || before.project_id !== edit.projectId || current.project_id !== edit.projectId
    || before.stage_id !== edit.stageId || current.stage_id !== edit.stageId
    || before.source_type !== 'project' || current.source_type !== 'project'
    || before.content_format !== current.content_format || before.created_at !== current.created_at) return false
  const newer = canonicalizeSyncTimestamp(edit.editedAt) > canonicalizeSyncTimestamp(remoteAt)
  const versions = <T>(a: T, b: T): T[] => newer ? [b, a] : [a, b]
  let stale = false
  function field<T>(base: T, local: T, remote: T): T {
    if (local === base) return remote
    if (remote !== base && remote !== local && !newer) stale = true
    return local
  }
  function text(base: string, local: string, remote: string, html = false): string | null {
    if (local === base || remote === base || local === remote) {
      const value = field(base, local, remote)
      return html && value !== base && !htmlTokens(value, { left: 1_048_576 }) ? null : value
    }
    const result = (html ? mergeHtml : mergeText)(base, versions(local, remote))
    // A wholly superseded draft must remain in the open editor.
    return !newer && result === remote ? null : result
  }

  const title = text(before.title, edit.title, current.title)
  const content = text(before.content, edit.content, current.content, before.content_format === 'html')
  const tags = members(before.tags, versions(edit.tags, current.tags))
  const ids = (items: Item[]) => items.map(item => item.id)
  const order = members(ids(before.checklist), versions(ids(edit.checklist), ids(current.checklist)))
  if (title === null || content === null || !tags || !order) return false
  const index = (items: Item[]) => new Map(items.map(item => [item.id, item]))
  const original = index(before.checklist), local = index(edit.checklist), remote = index(current.checklist)
  const checklist: Item[] = []
  for (const id of order) {
    const base = original.get(id), a = local.get(id), b = remote.get(id)
    if (!base) {
      if (a && b && (a.text !== b.text || a.checked !== b.checked)) return false
      checklist.push({ ...(a ?? b)! })
    } else {
      if (!a || !b) return false
      const merged = text(base.text, a.text, b.text)
      if (merged === null) return false
      checklist.push({ id, text: merged, checked: field(base.checked, a.checked, b.checked) })
    }
  }
  const update = {
    title, content, checklist, tags, pinned: field(before.pinned, edit.pinned, current.pinned),
    ...(edit.color === undefined ? {} : { color: field(before.color, edit.color, current.color) }),
    ...(edit.archived === undefined ? {} : { archived: field(before.archived, edit.archived, current.archived) }),
    ...(edit.sortOrder === undefined ? {} : { sortOrder: field(before.sort_order, edit.sortOrder, current.sort_order) }),
  }
  if (stale) return false
  Object.assign(edit, update)
  return true
}
