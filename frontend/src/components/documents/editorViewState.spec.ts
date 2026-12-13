import { afterEach, expect, it, vi } from 'vitest'
import { readEditorViewState, writeEditorViewState } from './editorViewState'

afterEach(() => vi.unstubAllGlobals())

it('keeps only view preferences under the owner key and accepts Desktop v1', () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { setItem: values.set.bind(values), getItem: values.get.bind(values) })
  const view = { selection: 9, scrollTop: 112.5, zoom: 120, typewriterMode: true }
  const extended = { ...view, text: 'not a preference' }
  writeEditorViewState('first', extended)
  expect(JSON.parse(values.get('first')!)).toEqual({ version: 1, ...view })
  expect(readEditorViewState('first')).toEqual({ version: 1, ...view })
  expect(readEditorViewState('second')).toBeNull()
  values.set('old', '{"selection":0,"scrollTop":-5,"zoom":999}')
  expect(readEditorViewState('old')).toEqual({ version: 1, selection: 1, scrollTop: 0, zoom: 100, typewriterMode: false })
  values.set('broken', '{"selection":"bad","scrollTop":0}')
  expect(readEditorViewState('broken')).toBeNull()
})

it('allows editing with storage disabled', () => {
  const blocked = () => { throw new Error('restricted') }
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked })
  expect(readEditorViewState('key')).toBeNull()
  writeEditorViewState('key', { selection: 1, scrollTop: 0, zoom: 100, typewriterMode: false })
})
