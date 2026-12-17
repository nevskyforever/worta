import { describe, expect, it } from 'vitest'

import inventoryEffects from '@/cloud/inventoryEffects.json'
import { shopCatalog } from '@/platform/web/onlineGame'
import { itemPresentation } from '@/platform/web/itemPresentation'
import { awardIcons, gameLabel, gameSprite, itemIcon } from './gameArt'

describe('Game illustrations', () => {
  it('keeps the lavender, compass and poppies on their bottles in price order', () => {
    expect(itemIcon('Lavender Margins')).toBe('perfume-15')
    expect(itemIcon('Northless Passage')).toBe('perfume-19')
    expect(itemIcon('Poppies in the Epilogue')).toBe('perfume-28')
  })

  it('covers the entire catalog, including inventory rewards, without altering the keys', () => {
    const keys = [...shopCatalog.map(([, key]) => key), ...Object.keys(inventoryEffects.Награды)]
    const art = keys.map(key => {
      const icon = itemIcon(key)
      expect(icon, key).not.toBe('unknown')
      expect(gameSprite(icon), key).not.toEqual(gameSprite('unknown'))
      expect(itemIcon(gameLabel(key))).toEqual(icon)
      expect(itemIcon(itemPresentation(key).name), key).toEqual(icon)
      return gameSprite(icon)
    })
    expect(new Set(art.map(sprite => JSON.stringify(sprite))).size).toBe(keys.length)
    expect(itemIcon('Незнакомый предмет')).toBe('unknown')
  })

  it('offers the universal cup first, plus 32 different illustrations', () => {
    expect(awardIcons[0]).toBe('cup')
    expect(awardIcons).toHaveLength(33)
    const sprites = awardIcons.map(gameSprite)
    expect(sprites).not.toContainEqual(gameSprite('unknown'))
    expect(new Set(sprites.map(sprite => JSON.stringify(sprite))).size).toBe(33)
  })
})
