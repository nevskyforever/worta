// @vitest-environment node
import { expect, it } from 'vitest'
import { mergeDocument } from './webDocumentChanges'
import { mergeText } from './materialChanges'

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const doc = (...content: unknown[]) => ({ type: 'doc', content })

it('matches rewritten neighbours across a deleted paragraph and keeps independent inline formatting', () => {
  const base = doc(paragraph('old'), paragraph('one two three'), paragraph('style'))
  const bold = { type: 'text', text: 'style', marks: [{ type: 'bold' }] }
  const left = doc(paragraph('one three'), { type: 'paragraph', content: [bold] })
  const right = doc(paragraph('old'), paragraph('one two three 🌙'), paragraph('style!'), paragraph('new'))
  const expected = doc(
    paragraph('one three 🌙'),
    { type: 'paragraph', content: [bold, { type: 'text', text: '!' }] },
    paragraph('new'),
  )
  expect(mergeDocument(base, [left, right])).toEqual(expected)
  expect(mergeDocument(base, [right, left])).toEqual(expected)
  expect(mergeDocument(base, [expected, expected])).toEqual(expected)
})

it('preserves new list items and changes to two nested blocks without reviving an old list item', () => {
  const list = (...rows: string[]) =>
    doc({ type: 'bulletList', content: rows.map((text) => ({ type: 'listItem', content: [paragraph(text)] })) })
  const base = list('old', 'A', 'B')
  const left = list('A', 'B!')
  const right = list('old', 'a', 'B', 'C')
  expect(mergeDocument(base, [left, right])).toEqual(list('a', 'B!', 'C'))
})

it('merges marks, paragraph attributes, hard breaks and changes to emoji as separate edits', () => {
  const bold = { type: 'bold' },
    italic = { type: 'italic' }
  const marked = (marks: unknown[], extra: unknown[] = []) => ({
    type: 'paragraph',
    content: [{ type: 'text', text: 'Ветер 🌬️', marks }, ...extra],
  })
  const br = { type: 'hardBreak' },
    after = { type: 'text', text: 'Небо 🌌' }
  const aligned = { attrs: { textAlign: 'right' } }
  const base = doc(paragraph('Ветер 🌬️'))
  const left = doc({ ...marked([bold]), ...aligned })
  const right = doc(marked([italic], [br, after]))
  expect(mergeDocument(base, [left, right])).toEqual(doc({ ...marked([bold, italic], [br, after]), ...aligned }))
})

it('keeps additions through overlapping deletes, deduplicates inserts and resolves competing edits by rank', () => {
  expect(mergeText('абв', ['ябв', 'абю', ''])).toBe('яю')
  expect(mergeText('абв', ['аХв', 'аУв', 'аХв'])).toBe('аХв')
  expect(mergeText('абв', ['абвкон', 'абвконец'])).toBe('абвконец')
  expect(mergeText('старт', ['старт + первый', 'старт + второй'])).toBe('старт + первый + второй')
  const book = 'в'.repeat(15000)
  expect(mergeText(book, ['а' + book + 'я', book + '!'])).toBe('а' + book + 'я!')
})

it('preserves every untouched glyph around two independent changes', () => {
  const s = 'abcdefghij'
  for (let i = 0; i < s.length; i++) {
    for (let j = 0; j <= s.length; j++) {
      const del = s.slice(0, i) + s.slice(i + 1)
      const add = s.slice(0, j) + '💡' + s.slice(j)
      const expected = add.replace(s[i]!, '')
      expect(mergeText(s, [del, add])).toBe(expected)
      expect(mergeText(s, [add, del])).toBe(expected)
    }
  }
})

it('never emits malformed trees or guesses the middle of unalignable long rewrites', () => {
  const a = doc(paragraph('a'))
  expect(mergeDocument(a, [a, doc({ type: 'unknown' })])).toBeNull()
  expect(mergeText('a'.repeat(3000), ['b'.repeat(3000), 'a'.repeat(3000) + '!'])).toBeNull()
})

it('aligns a long paragraph even when both its ends and its midpoint changed', () => {
  const page = Array.from({ length: 6000 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
  const revised = '(' + page.slice(0, 3000) + 'middle' + page.slice(3000) + ')'
  const peer = page.slice(0, 1750) + '🪶' + page.slice(1750)
  expect(mergeText(page, [revised, peer]) === '(' + peer.slice(0, 3002) + 'middle' + page.slice(3000) + ')').toBe(true)
})
