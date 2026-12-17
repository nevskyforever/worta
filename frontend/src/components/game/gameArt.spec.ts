import { describe, expect, it } from 'vitest'

import gameSource from '../../../src-tauri/src/game.rs?raw'
import { awardIcons, gameLabel, gameSprite, itemIcon } from './gameArt'
import { rewardEffects } from './rewardEffects'

describe('Game illustrations', () => {
  it('covers the entire catalog, including inventory rewards, without altering the keys', () => {
    // Exercise both the canonical keys and the original emoji-prefixed display names.
    const catalog = gameSource.slice(gameSource.indexOf('const ITEM_METADATA:'), gameSource.indexOf('fn catalog_metadata('))
    const items = Array.from(catalog.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)"/g))
    expect(items.length).toBeGreaterThanOrEqual(81)
    const art = items.map(([, key, name]) => {
      const icon = itemIcon(key!)
      expect(icon, key).not.toBe('unknown')
      expect(gameSprite(icon), key).not.toEqual(gameSprite('unknown'))
      expect(itemIcon(gameLabel(key!))).toEqual(icon)
      expect(itemIcon(name!), key).toEqual(icon)
      return gameSprite(icon)
    })
    expect(new Set(art.map(sprite => JSON.stringify(sprite))).size).toBe(items.length)
    expect(itemIcon('Незнакомый предмет')).toBe('unknown')
  })

  it('displays the exact bonus for each award before the engine merges stackable effects', () => {
    const catalog = gameSource.slice(gameSource.indexOf('const QUEST_REWARD_BUFFS:'), gameSource.indexOf('fn quest_reward_inventory_buff('))
    const bonuses = Array.from(catalog.matchAll(/\(\s*"([^"]+)",\s*"([^"]+)",\s*"([^"]+)"/g))
    const descriptions = new Map([
      ['health_recovery', 'восстановлению здоровья'],
      ['exp', 'коэффициенту опыта'],
      ['coins', 'коэффициенту монет'],
    ])
    expect(bonuses).toHaveLength(43)
    for (const [, name, target, amount] of bonuses) {
      const description = rewardEffects.get(gameLabel(name!))
      expect(description, name).toContain(descriptions.get(target!))
      expect(description, name).toContain('+' + amount + ' ')
    }
    expect(rewardEffects.get('Корона Первой Эпохи')).toBe('+1 к коэффициенту опыта')
    expect(rewardEffects.get('Перо Миллионера')).toBe('+1 к коэффициенту заработка')
    expect(rewardEffects.size).toBe(bonuses.length + 2)
  })

  it('offers the universal cup first, plus 32 different illustrations', () => {
    expect(awardIcons[0]).toBe('cup')
    expect(awardIcons).toHaveLength(33)
    const sprites = awardIcons.map(gameSprite)
    expect(sprites).not.toContainEqual(gameSprite('unknown'))
    expect(new Set(sprites.map(sprite => JSON.stringify(sprite))).size).toBe(33)
  })
})
