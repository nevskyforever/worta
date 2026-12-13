<script setup lang="ts">
import { consumableEffect } from '@/cloud/gameProjectTransition'
import { itemPresentation } from '@/platform/web/itemPresentation'
import { computed, ref, watch } from 'vue'
import InventoryShopPanel from '@/components/game/InventoryShopPanel.vue'
import PurchaseConfirmDialog from '@/components/game/PurchaseConfirmDialog.vue'
import ShoppingCart from '@/components/game/ShoppingCart.vue'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { shopCatalog, shopOffer } from '@/platform/web/onlineGame'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { GameItem, InventoryCommand, ShopCatalog } from '@/types/game'
import { cartCapacity, clampCartCount, reconcileCart, type CartEntry } from '@/utils/gameCart'

const props = defineProps<{
  consumablesWritable: boolean
  inventoryCategory?: string
  state: AccountGameBase
  view: string
  busy: boolean
  failed: boolean
  trade: (index: number, operation: 'buy' | 'sell' | 'use', count: number) => Promise<boolean | undefined>
}>()
defineEmits<{ refresh: []; freeze: []; inventoryCategory: [category: string] }>()
const t = useLocaleStore().translate
const notifications = useNotificationsStore()
const shop = computed<ShopCatalog>(() => {
  const state = props.state
  const offers = shopCatalog.map((_, index) => shopOffer(state, index))
  const categories = [...new Set(offers.map(item => item.category))].map(category => ({
    name: category, key: category, items: offers.filter(item => item.category === category).map(item => ({
      id: String(item.index), key: item.name, ...itemPresentation(item.name), category, count: item.count, level: item.level,
      price: item.buy, sell_price: item.sell, buy: true, can_buy: item.canBuy,
      maximum_quantity: shopCatalog[item.index]![4], sellable: true,
      usable: props.consumablesWritable && category === 'Зелья' && !!consumableEffect(item.name, Number(state.max_health)),
    })),
  }))
  return { categories, custom_awards: { items: [] } }
})

const inventory = computed(() => {
  const categories = shop.value.categories.map(category => ({
    ...category, items: category.items.filter(item => item.count > 0),
  }))
  for (const { category, item_id, count } of props.state.inventory) {
    let group = categories.find(row => row.key === category)
    if (!group) {
      group = { name: category, key: category, items: [] }
      categories.push(group)
    }
    if (!group.items.some(item => item.key === item_id)) group.items.push({
      id: JSON.stringify([category, item_id]), key: item_id, ...itemPresentation(item_id), category, count,
      buy: false, usable: false, sellable: false,
    })
  }
  return { categories }
})
const pending = ref<CartEntry | null>(null)
const lines = ref<CartEntry[]>([])
const checkingOut = ref(false)
const locked = computed(() => props.busy || checkingOut.value || props.failed)
const displayed = computed(() => lines.value.map(line => ({
  ...line, maximumCount: Math.min(1000, cartCapacity(line.item, inventory.value) ?? 1000),
})))
function change(id: string, count: number) {
  const item = shop.value.categories.flatMap(group => group.items).find(row => row.id === id)
  if (!item || locked.value) return
  const next = Math.min(1000, clampCartCount(item, inventory.value, count))
  const line = lines.value.find(row => row.item.id === id)
  if (!next) lines.value = lines.value.filter(row => row.item.id !== id)
  else if (line) line.count = next
  else lines.value.push({ item, count: next })
}
function add(item: GameItem, count: number) {
  const existing = lines.value.find(row => row.item.id === item.id)
  change(item.id, count + (existing?.count ?? 0))
  pending.value = null
}
function request(command: InventoryCommand, operation: 'buy' | 'sell' | 'use') {
  if (locked.value) return
  const item = shop.value.categories.find(row => row.key === command.category)?.items.find(row => row.key === command.item_id)
  if (!item) return
  if (operation !== 'buy') void props.trade(Number(item.id), operation, command.count)
  else pending.value = { item, count: command.count }
}
async function confirm() {
  const entry = pending.value
  if (!entry || locked.value) return
  pending.value = null
  if (await props.trade(Number(entry.item.id), 'buy', entry.count))
    lines.value = reconcileCart(lines.value, inventory.value)
}
async function checkout() {
  if (locked.value || !lines.value.length) return
  checkingOut.value = true
  try {
    // Desktop also buys each line separately. Remove only confirmed lines.
    while (lines.value.length) {
      const { item, count } = lines.value[0]!
      if (!await props.trade(Number(item.id), 'buy', count)) return
      lines.value.shift()
    }
    notifications.success(t('Покупки оформлены.'))
  } finally { checkingOut.value = false }
}
watch(() => props.view, () => { pending.value = null })
</script>
<template>
  <PurchaseConfirmDialog :item="pending?.item ?? null" :count="pending?.count ?? 1" :busy="locked"
    @confirm="confirm" @cancel="pending = null" @add-to-cart="pending && add(pending.item, pending.count)" />
  <ShoppingCart :lines="displayed" :coins="Number(state.coins)" :can-open-credit="false" :credit-allowed="false"
    :busy="locked" @change="change" @remove="change($event, 0)" @clear="lines = []" @checkout="checkout" />
  <p v-if="failed" role="alert">{{ t('Не удалось сохранить изменения.') }}
    <button type="button" class="nf-button" @click="$emit('refresh')">{{ t('Обновить') }}</button>
  </p>
  <section v-if="view === 'shop' || view === 'inventory'" :data-testid="view === 'shop' ? 'game-shop' : 'cloud-game-inventory'">
    <InventoryShopPanel :key="view" :inventory="inventory" :shop="shop" :busy="locked" :view="view"
      :initial-inventory-category="inventoryCategory" @inventory-category="$emit('inventoryCategory', $event)"
      :can-open-credit="false" @freeze="$emit('freeze')" @buy="request($event, 'buy')" @use="request($event, 'use')" @sell="request($event, 'sell')" @add-to-cart="add" />
  </section>
</template>
