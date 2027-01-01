import { expect, it } from 'vitest'
import { changedTextSymbols, manuscriptText } from './documentActivity'

it.each([
  ['Дом', 'Том', 1], ['abcXYZ', 'ab🙂cXYZ', 1], ['два', 'два', 0],
  ['abc', '', 3], ['😃💡а', '💡💡б', 2], ['abcd', 'xbydz', 3],
  ['a12bc', 'zbc9', 5], ['a12bc', 'z2b9', 3],
] as const)('compares Unicode edits from %s to %s', (before, after, count) => {
  expect(changedTextSymbols(before, after)).toBe(count)
})

it('ignores marks, paragraph boundaries and editor attributes', () => {
  const text = manuscriptText({ type: 'doc', content: [
    { type: 'paragraph', attrs: { text: 'metadata' }, content: [{ type: 'text', text: 'До', marks: [{ type: 'bold' }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'м' }] },
  ] })
  expect(text).toBe('Дом')
})
