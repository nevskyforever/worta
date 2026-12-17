<script setup lang="ts">
import { isTimedPotion } from '@/cloud/gameItemEffects'
import { consumableEffect, equipmentCapacity, nextDailyOption } from '@/cloud/gameProjectTransition'
import { itemPresentation } from '@/platform/web/itemPresentation'
import CreditConfirmDialog from '@/components/game/CreditConfirmDialog.vue'
import { bankView, previewBank } from '@/cloud/gameBank'
import { computed, nextTick, ref, watch } from 'vue'
import InventoryShopPanel from '@/components/game/InventoryShopPanel.vue'
import ShoppingCart from '@/components/game/ShoppingCart.vue'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { shopCatalog, shopOffer } from '@/platform/web/onlineGame'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { GameItem, InventoryCommand, ShopCatalog } from '@/types/game'
import { cartCapacity, clampCartCount, coinShortfall, reconcileCart, type CartEntry } from '@/utils/gameCart'

const props = defineProps<{
  bankWritable: boolean
  borrow: (tenths: number, days: number) => Promise<boolean | undefined>
  consumablesWritable: boolean
  tokenWritable?: boolean
  itemEffectWritable?: boolean
  equipmentWritable?: boolean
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
      available_for_level: state.level >= item.level, credit_allowed: item.name !== 'Лотерейный билет',
      maximum_quantity: shopCatalog[item.index]![4], sellable: true,
      usable: item.name === 'Жетон новой цели' ? !!props.tokenWritable && !!nextDailyOption(state)
        : item.name === 'Лотерейный билет' || isTimedPotion(item.name)
        ? !!props.itemEffectWritable : category === 'Предметы'
        ? !!props.equipmentWritable && equipmentCapacity(state, item.name) > 0
        : props.consumablesWritable && category === 'Зелья' && !!consumableEffect(item.name, Number(state.max_health)),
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
const cart = ref<InstanceType<typeof ShoppingCart> | null>(null)
const lines = ref<CartEntry[]>([])
const checkingOut = ref(false)
const locked = computed(() => props.busy || checkingOut.value || props.failed)
watch([shop, checkingOut], () => {
  // Checkout removes each confirmed line itself, after the server responds.
  if (!checkingOut.value) lines.value = reconcileCart(lines.value, inventory.value, shop.value)
})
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
  if (operation === 'use' && command.category === 'Предметы'
    && command.item_id !== 'Лотерейный билет' && command.count > (command.item_id === 'Жетон новой цели' ? 1 : equipmentCapacity(props.state, command.item_id))) {
    notifications.error(t('Этот предмет нельзя использовать напрямую.'))
    return
  }
  if (operation !== 'buy') void props.trade(Number(item.id), operation, command.count)
  else {
    pending.value = { item, count: command.count }
    void confirm()
  }
}
const credit = ref<{ amount: number; days: number; entry: CartEntry | null; preview: ReturnType<typeof previewBank> } | null>(null)
const canBorrow = computed(() => props.bankWritable && !!bankView(props.state).can_open_credit)
const creditAllowed = computed(() => lines.value.every(line => line.item.credit_allowed !== false))
function shortfall(entry: CartEntry | null) {
  const total = (entry ? [entry] : lines.value).reduce((sum, line) => sum + (line.item.price ?? 0) * line.count, 0)
  return coinShortfall(total, Number(props.state.coins))
}
function offerCredit(entry: CartEntry | null, days: number) {
  if (!canBorrow.value || (entry ? entry.item.credit_allowed === false : !creditAllowed.value)) return
  const amount = shortfall(entry)
  days = Math.floor(days)
  if (!amount || !Number.isSafeInteger(days) || days < 1 || days > 36500) {
    notifications.error(t('Не удалось сохранить изменения.'))
    return
  }
  const preview = previewBank({product_type:'credit', amount, days, allow_interest_withdrawal:false}, Number(props.state.coins))
  credit.value = { amount, days, entry, preview }
}
async function confirmCredit() {
  const loan = credit.value
  if (!loan || locked.value) return
  credit.value = null
  if (!canBorrow.value || shortfall(loan.entry) !== loan.amount || loan.entry !== pending.value) return
  if (!await props.borrow(Math.round(loan.amount * 10), loan.days)) return
  await nextTick()
  if (shortfall(loan.entry)) return
  if (loan.entry) await confirm()
  else await checkout(false, 0)
}
async function confirm() {
  const entry = pending.value
  if (!entry || locked.value) return
  if (shortfall(entry)) return offerCredit(entry, 30)
  pending.value = null
  await props.trade(Number(entry.item.id), 'buy', entry.count)
}
async function checkout(useCredit: boolean, days: number) {
  if (locked.value || !lines.value.length) return
  if (shortfall(null)) {
    if (useCredit) offerCredit(null, days)
    return
  }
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
watch(() => props.view, () => { pending.value = null; credit.value = null })
</script>
<template>
  <CreditConfirmDialog :preview="credit?.preview ?? null" :amount="credit?.amount ?? 0" :days="credit?.days ?? 0"
    :busy="locked" @cancel="credit = null; pending = null" @confirm="confirmCredit" />
  <ShoppingCart ref="cart" :floating="view !== 'shop' && view !== 'inventory'"
    :lines="displayed" :coins="Number(state.coins)" :can-open-credit="canBorrow" :credit-allowed="creditAllowed"
    :busy="locked" @change="change" @remove="change($event, 0)" @clear="lines = []" @checkout="checkout" />
  <p v-if="failed" role="alert">{{ t('Не удалось сохранить изменения.') }}
    <button type="button" class="nf-button" @click="$emit('refresh')">{{ t('Обновить') }}</button>
  </p>
  <section v-if="view === 'shop' || view === 'inventory'" :data-testid="view === 'shop' ? 'game-shop' : 'cloud-game-inventory'">
    <InventoryShopPanel :key="view" :inventory="inventory" :shop="shop" :busy="locked" :view="view"
      :cart-lines="displayed" :coins="Number(state.coins)" @open-cart="cart?.open()"
      :initial-inventory-category="inventoryCategory" @inventory-category="$emit('inventoryCategory', $event)"
      :can-open-credit="canBorrow" @freeze="$emit('freeze')" @buy="request($event, 'buy')" @use="request($event, 'use')" @sell="request($event, 'sell')" @add-to-cart="add" />
  </section>
</template>
