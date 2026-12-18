import type { GameInventory, GameItem, ShopCatalog } from '@/types/game'

export interface CartEntry {
  item: GameItem
  count: number
}

// Prices and account trades use tenths. A floating-point residue must not
// trigger a credit offer when the displayed balance covers the order.
export function coinShortfall(total: number, coins: number): number {
  // A merged debt may include fractions of a tenth. The offered credit must
  // cover that remainder as well as the purchase.
  if (coins < 0) return Math.max(0, Math.ceil((total - coins - 1e-9) * 10) / 10)
  return Math.max(0, Math.round((total - coins) * 10) / 10)
}

export function inventoryItemCount(item: GameItem, inventory: GameInventory): number {
  return inventory.categories
    .find((category) => category.key === item.category)?.items
    .find((inventoryItem) => inventoryItem.key === item.key)?.count ?? 0
}

export function cartCapacity(item: GameItem, inventory: GameInventory): number | null {
  if (item.maximum_quantity === null || item.maximum_quantity === undefined) return null
  return Math.max(0, item.maximum_quantity - inventoryItemCount(item, inventory))
}

export function clampCartCount(
  item: GameItem,
  inventory: GameInventory,
  requestedTotal: number,
): number {
  const normalized = Math.max(0, Math.floor(requestedTotal))
  const capacity = cartCapacity(item, inventory)
  return capacity === null ? normalized : Math.min(normalized, capacity)
}

export function reconcileCart<T extends CartEntry>(lines: T[], inventory: GameInventory, shop?: ShopCatalog): T[] {
  return lines.flatMap((line) => {
    // Level-dependent prices can change while the cart is open.
    const item = shop?.categories.find(group => group.key === line.item.category)
      ?.items.find(offer => offer.key === line.item.key) ?? line.item
    const count = clampCartCount(item, inventory, line.count)
    return count > 0 ? [{ ...line, item, count }] : []
  })
}
