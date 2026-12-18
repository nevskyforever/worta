import { describe, expect, it } from 'vitest'

import type { GameInventory, GameItem } from '@/types/game'
import { cartCapacity, clampCartCount, coinShortfall, reconcileCart } from './gameCart'

function item(maximumQuantity: number | null): GameItem {
  return {
    id: 'Предметы:test', key: 'test', category: 'Предметы', name: 'test', description: '', count: 0,
    sellable: false, usable: false, buy: true, maximum_quantity: maximumQuantity,
  }
}

function inventory(count: number): GameInventory {
  return {
    categories: [{
      key: 'Предметы', name: 'Предметы',
      items: [{ ...item(5), count }],
    }],
  }
}

describe('game cart inventory limits', () => {
  it('only offers credit for a positive shortfall in tenths of a coin', () => {
    expect(coinShortfall(0.1 + 0.2, 0.3)).toBe(0)
    expect(coinShortfall(652.5, 600.1)).toBe(52.4)
    expect(coinShortfall(435, 500)).toBe(0)
    expect(coinShortfall(29, -0.125)).toBe(29.2)
    expect(coinShortfall(29, -0.1)).toBe(29.1)
  })

  it('clamps requested quantities to the remaining inventory capacity', () => {
    expect(cartCapacity(item(5), inventory(3))).toBe(2)
    expect(clampCartCount(item(5), inventory(3), 10)).toBe(2)
    expect(clampCartCount(item(5), inventory(3), 1 + 10)).toBe(2)
    expect(clampCartCount(item(1), inventory(0), 2)).toBe(1)
    expect(clampCartCount(item(5), inventory(5), 1)).toBe(0)
    expect(clampCartCount(item(1), inventory(2), 1)).toBe(0)
  })

  it('reconciles an open cart when inventory changes', () => {
    const limited = item(5)
    expect(reconcileCart([{ item: limited, count: 3 }], inventory(4)))
      .toEqual([{ item: limited, count: 1 }])
    expect(reconcileCart([{ item: limited, count: 3 }], inventory(5))).toEqual([])
  })

  it('updates the displayed price and limit from the latest offer without changing the saved item', () => {
    const original = { ...item(5), price: 100 }
    const offer = { ...original, price: 115, maximum_quantity: 3 }
    const catalog = {
      categories: [{ key: offer.category, name: offer.category, items: [offer] }],
      custom_awards: { items: [] },
    }
    expect(reconcileCart([{ item: original, count: 3 }], inventory(1), catalog))
      .toEqual([{ item: offer, count: 2 }])
    expect(original.price).toBe(100)
  })

  it('keeps unlimited items unrestricted', () => {
    expect(cartCapacity(item(null), inventory(999))).toBeNull()
    expect(clampCartCount(item(null), inventory(999), 10_000)).toBe(10_000)
  })
})
