import { describe, expect, it } from 'vitest'
import native from '../../../src-tauri/src/game.rs?raw'
import { shopCatalog } from './onlineGame'
import { itemPresentation } from './itemPresentation'

describe('Desktop item presentation', () => {
  it('matches every native item and reward without modifying saved keys', () => {
    const source = native.slice(native.indexOf('const ITEM_METADATA:'), native.indexOf('fn catalog_metadata('))
    const rows = source.split('\n').filter(line => line.trim().startsWith('("'))
    expect(rows.length).toBeGreaterThan(shopCatalog.length)
    for (const row of rows) {
      const [key, name, description, effect] = JSON.parse('[' + row.trim().slice(1, -2)
        .replace(/Some\((".*")\)$/, '$1').replace(/None$/, 'null') + ']')
      expect(itemPresentation(key)).toEqual({ name, description, effect: effect ?? null, known: true })
    }
    for (const [, key] of shopCatalog) expect(itemPresentation(key).known).toBe(true)
  })

  it('recognizes native legacy aliases and preserves unknown names', () => {
    expect(itemPresentation('Знак дисциплины')).toEqual(itemPresentation('⭐️ Знак дисциплины'))
    expect(itemPresentation('Моя вещь')).toMatchObject({ name: 'Моя вещь', known: false })
  })
})
