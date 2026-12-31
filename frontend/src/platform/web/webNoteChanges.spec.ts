// @vitest-environment node
import { expect, it } from 'vitest'
import type { NoteSyncRecord } from '@/cloud/noteSyncCodec'
import type { MaterialEdit } from './materialAuthor'
import { mergeNoteChanges } from './webNoteChanges'

const early = '2026-10-01T00:00:00.000001Z'
const late = '2026-10-01T00:00:00.000002Z'
function note(content = 'one two three', html = false): NoteSyncRecord {
  return {
    id: 'n', project_id: 'p', stage_id: null, source_type: 'project', source_map_id: null, source_node_id: null,
    content_format: html ? 'html' : 'plain', title: 'Title', content, color: 'default', tags: ['old'],
    archived: false, pinned: false, sort_order: 0, metadata: {}, created_at: early, updated_at: early,
    checklist: [{ id: 'a', text: 'old', checked: false }, { id: 'b', text: 'remove', checked: false }],
  }
}
function edit(base: NoteSyncRecord, at = early): Extract<MaterialEdit, { kind: 'note' }> {
  return {
    kind: 'note', projectId: 'p', stageId: null, noteId: 'n', create: false, editedAt: at,
    cursor: 9, eventId: crypto.randomUUID(), title: base.title, content: base.content, color: base.color,
    pinned: base.pinned, archived: base.archived, tags: [...base.tags], checklist: structuredClone(base.checklist),
  }
}

it('combines additions, deletion, fields and checklist flags by stable ID across clocks', () => {
  const local = edit(note())
  local.content = 'one three'
  local.color = 'blue'
  local.tags = ['first']
  local.checklist = [{ id: 'a', text: 'new', checked: false }]
  const current = note('one two three!')
  current.tags.push('second')
  current.archived = true
  current.title = 'New title'
  current.checklist[0]!.checked = true
  current.checklist.push({ id: 'c', text: 'keep', checked: false })
  expect(mergeNoteChanges(note(), current, local, late)).toBe(true)
  expect(local).toMatchObject({
    content: 'one three!', title: 'New title', color: 'blue', archived: true, tags: ['first', 'second'],
    checklist: [{ id: 'a', text: 'new', checked: true }, { id: 'c', text: 'keep', checked: false }],
  })
})
it('keeps simultaneous insertions ordered by the edit instant, without duplicating equal inserts', () => {
  for (const [at, text, expected] of [[late, 'aЯb', 'a🌞Яb'], [early, 'aЯb', 'aЯ🌞b'], [late, 'a🌞b', 'a🌞b']] as const) {
    const base = note('ab'), local = edit(base, at)
    local.content = text
    expect(mergeNoteChanges(base, note('a🌞b'), local, at === early ? late : early)).toBe(true)
    expect(local.content).toBe(expected)
  }
})
it('preserves complete HTML formatting, links and entities while merging independent text edits', () => {
  const base = note('<p>Кот &amp; дом</p><p>Дождь</p>', true)
  const local = edit(base)
  local.content = '<p>Кот &amp; дом</p><p>Дождь!</p>'
  const link = '<a href="https://example.org/" rel="noopener noreferrer">Кот</a>'
  const newer = note('<p>' + link + ' &amp; дом</p><p>Дождь</p>', true)
  expect(mergeNoteChanges(base, newer, local, late)).toBe(true)
  expect(local.content).toBe('<p>' + link + ' &amp; дом</p><p>Дождь!</p>')
})
it('leaves the draft intact on malformed markup, crossing tags, repeated checklist IDs or owner mismatch', () => {
  const base = note('<p>ab</p>', true)
  for (const remote of ['<p><b>ab</p>', '<p><i>ab</i></p>', '<script>ab</script>']) {
    const local = edit(base)
    local.content = '<p><b>ab</b></p>'
    const next = note(remote, true)
    next.title = 'Remote title'
    const original = structuredClone(local)
    expect(mergeNoteChanges(base, next, local, late)).toBe(false)
    expect(local).toEqual(original)
  }
  const duplicate = note()
  duplicate.checklist.push(duplicate.checklist[0]!)
  expect(mergeNoteChanges(note(), duplicate, edit(note()), late)).toBe(false)
  expect(mergeNoteChanges(note(), { ...note(), stage_id: 'other' }, edit(note()), late)).toBe(false)
})
it('does not silently consume a superseded draft or choose an unrelated same-ID addition', () => {
  const base = note('abc'), local = edit(base)
  local.content = 'axc'
  expect(mergeNoteChanges(base, note('ayc'), local, late)).toBe(false)
  expect(local.content).toBe('axc')
  const remote = note('abc')
  remote.checklist.push({ id: 'c', text: 'second', checked: true })
  local.checklist.push({ id: 'c', text: 'first', checked: false })
  expect(mergeNoteChanges(base, remote, local, late)).toBe(false)
})
