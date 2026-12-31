<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { addOutline, cartOutline, checkmarkOutline, chevronForwardOutline, closeCircleOutline, lockClosedOutline, searchOutline } from 'ionicons/icons'
import { computed, ref, watch } from 'vue'

import inventoryEffects from '@/cloud/inventoryEffects.json'
import { activeWritingPerfumes, writingPerfumes } from '@/cloud/perfumes'
import { useLocaleStore } from '@/stores/locale'
import type { GameInventory, GameItem, InventoryCommand, ShopCatalog } from '@/types/game'
import { cartCapacity, coinShortfall, inventoryItemCount } from '@/utils/gameCart'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import PurchaseConfirmDialog from './PurchaseConfirmDialog.vue'
import type { CartLine } from './ShoppingCart.vue'
import { gameLabel, itemIcon } from './gameArt'

const props = defineProps<{
  inventory: GameInventory
  shop: ShopCatalog
  busy: boolean
  readOnly?: boolean
  view: 'inventory' | 'shop'
  canOpenCredit: boolean
  hideFreeze?: boolean
  initialInventoryCategory?: string
  cartLines?: CartLine[]
  coins?: number
}>()

const emit = defineEmits<{
  buy: [payload: InventoryCommand]
  addToCart: [item: GameItem, count: number]
  openCart: []
  sell: [payload: InventoryCommand]
  use: [payload: InventoryCommand]
  freeze: []
  inventoryCategory: [category: string]
}>()

const locale = useLocaleStore()
const t = locale.translate
const allItems = 'Все'
const category = ref(allItems)
const search = ref('')
const searchInput = ref<HTMLInputElement>()
const searchCategory = ref(allItems)
const searchLabel = computed(() => props.view === 'inventory' ? t('Поиск по инвентарю') : t('Поиск по магазину'))
const selectedId = ref<string | null>(null)
const mode = ref<'inventory' | 'buy' | 'sell'>('inventory')
const count = ref(1)
const cartCount = computed(() => props.cartLines?.reduce((sum, line) => sum + line.count, 0) ?? 0)
const groups = computed(() =>
  props.view === 'inventory'
    ? props.inventory.categories.map((group) => ({
      ...group,
      items: group.items.filter((item) => item.count > 0),
    }))
    : props.shop.categories,
)
function normalize(text: string): string {
  return text.toLocaleLowerCase(locale.localeTag).normalize('NFD').replace(/\p{M}/gu, '')
}
const query = computed(() => normalize(search.value.trim()))
const categories = computed(() => {
  const words = query.value.split(/\s+/)
  const matches = groups.value.map(group => {
    if (!query.value) return group
    const items = group.items.filter(item => {
      const text = normalize([itemName(item), description(item), summary(item), itemEffect(item), t(group.name)].join(' '))
      return words.every(word => text.includes(word))
    })
    return { ...group, items }
  })
  return [{ key: allItems, name: allItems, items: matches.flatMap(group => group.items) }, ...matches]
})
// Searches begin across all categories. Narrowing a search is temporary and
// must not overwrite the inventory preference or the pre-search perfume tier.
const selectedCategory = computed(() => categories.value.find(group =>
  group.key === (query.value ? searchCategory.value : category.value)) ?? categories.value[0]!)
function clearSearch() {
  search.value = ''
  searchInput.value?.focus()
}
const tierLabels = { all: 'Все', budget: 'Бюджет', luxury: 'Люкс', niche: 'Ниша' } as const
type TierFilter = keyof typeof tierLabels
const categoryTier = ref<TierFilter>('all')
const searchTier = ref<TierFilter>('all')
const selectedTier = computed({
  get: () => query.value ? searchTier.value : categoryTier.value,
  set: (value: TierFilter) => {
    if (query.value) searchTier.value = value
    else categoryTier.value = value
  },
})

function perfumeTier(item: GameItem): Exclude<TierFilter, 'all'> | undefined {
  if (item.category !== 'Парфюм' || item.known === false) return
  // The original three bottles only take part in the display filter.
  if (item.key === 'First Cherry' || item.key === 'My Dance') return 'luxury'
  if (item.key === 'Marocco&Bejuin') return 'niche'
  const tier = writingPerfumes.get(item.key)?.tier
  if (tier === 'budget' || tier === 'luxury' || tier === 'niche') return tier
}

const rows = computed(() => selectedCategory.value.items.map(item => ({ item, tier: perfumeTier(item) })))
const tierCounts = computed(() => {
  const counts = { all: rows.value.length, budget: 0, luxury: 0, niche: 0 }
  for (const { tier } of rows.value) if (tier) counts[tier]++
  return counts
})
const visibleRows = computed(() => selectedTier.value === 'all'
  ? rows.value
  : rows.value.filter(row => row.tier === selectedTier.value))
const selection = computed(() => visibleRows.value.find(row => row.item.id === selectedId.value))
const current = computed(() => selection.value?.item)
const currentPerfume = computed(() => selection.value?.tier && writingPerfumes.get(selection.value.item.key))
const strongerPerfume = computed(() => {
  const perfume = currentPerfume.value
  if (!perfume) return
  const bottles = props.inventory.categories.find(group => group.key === 'Парфюм')?.items ?? []
  const winners = activeWritingPerfumes(key => bottles.some(item => item.key === key && item.count > 0))
  return winners.find(item => item.tier === perfume.tier && item.target === perfume.target && item.bonus > perfume.bonus)
})
const effect = computed(() => itemEffect(current.value))

function itemEffect(item?: GameItem): string {
  if (!item || item.known === false) return ''
  if (item.category === 'Награды') {
    const reward = Object.entries(inventoryEffects.Награды)
      .find(([key]) => gameLabel(key) === gameLabel(item.key))
    if (reward) return reward[1].map(buff => t(buff.description)).join(' ')
  }
  // The legacy inspiration potions all share the +25 label, even the +10 and +50 variants.
  if (item.category === 'Зелья' && item.description && item.effect === 'Восстанавливает 25 вдохновения') return ''
  // These short labels summarize the same effect already stated in the full description.
  if (item.description && ['Чернильница потока', 'Компас рукописи', 'Учебник мастерства', 'Медаль качества'].includes(item.key)) return ''
  return item.effect ? gameLabel(t(item.effect)) : ''
}

watch([() => props.view, () => props.initialInventoryCategory], () => {
  const preferred = props.view === 'inventory' && props.initialInventoryCategory
  category.value = preferred || allItems
}, { immediate: true })

watch(() => props.view, () => { search.value = '' })
watch(query, value => {
  if (!value) {
    searchCategory.value = allItems
    searchTier.value = 'all'
  }
})
watch([() => props.view, category], () => {
  categoryTier.value = 'all'
  close()
})
watch(current, (item) => { if (!item) close() })

function selectCategory(key: string): void {
  if (query.value) {
    if (searchCategory.value !== key) searchTier.value = 'all'
    searchCategory.value = key
    return
  }
  if (category.value === key) return
  category.value = key
  if (props.view === 'inventory') emit('inventoryCategory', key)
}

function itemName(item: GameItem): string {
  return item.known === false ? item.name : gameLabel(t(item.name))
}

function description(item: GameItem): string {
  return item.description ? t(item.description).split('\n').map(gameLabel).join('\n') : ''
}

function summary(item: GameItem): string {
  if (item.category === 'Награды' && item.known) return t('Получено')
  // Potion descriptions include the precise amount and duration.
  if (item.category !== 'Зелья' && item.effect) return gameLabel(t(item.effect))
  return description(item)
}

function isFreeze(item: GameItem): boolean {
  return item.key === 'Заморозка' || (item.known !== false && item.name.includes('Заморозка'))
}

function canPurchase(item: GameItem): boolean {
  if (!item.buy || item.available_for_level === false || cartCapacity(item, props.inventory) === 0) return false
  return !!item.can_buy || (props.canOpenCredit && item.credit_allowed !== false && !!item.available_for_level)
}

function queued(item: GameItem): number {
  return props.cartLines?.find(line => line.item.id === item.id)?.count ?? 0
}

const owned = computed(() => current.value ? inventoryItemCount(current.value, props.inventory) : 0)
const purchaseMaximum = computed(() => current.value
  ? Math.min(1_000, cartCapacity(current.value, props.inventory) ?? 1_000)
  : 0)
const maximum = computed(() => mode.value === 'buy' ? purchaseMaximum.value : Math.min(1_000, owned.value))
const showQuantity = computed(() => {
  const item = current.value
  if (!item || maximum.value < 1) return false
  if (mode.value === 'buy') return item.buy && item.available_for_level !== false
  return item.sellable || (item.usable && !isFreeze(item))
})
const valid = computed(() => Number.isSafeInteger(count.value) && count.value > 0 && count.value <= maximum.value)
const shortfall = computed(() => {
  if (!current.value || !valid.value || props.coins === undefined) return 0
  return coinShortfall((current.value.price ?? 0) * count.value, props.coins)
})
const canBuy = computed(() => !!current.value && valid.value && canPurchase(current.value)
  && (!shortfall.value || (props.canOpenCredit && current.value.credit_allowed !== false)))
const canAdd = computed(() => {
  const item = current.value
  if (!item || !valid.value || !canPurchase(item)) return false
  const line = props.cartLines?.find(entry => entry.item.id === item.id)
  const capacity = line?.maximumCount ?? cartCapacity(item, props.inventory)
  return capacity === null || count.value + (line?.count ?? 0) <= capacity
})

function open(item: GameItem): void {
  selectedId.value = item.id
  mode.value = props.view === 'shop' ? 'buy' : 'inventory'
  count.value = 1
}

function close(): void {
  selectedId.value = null
}

function quickAdd(item: GameItem): void {
  if (queued(item)) emit('openCart')
  else if (!props.busy && !props.readOnly && canPurchase(item)) emit('addToCart', item, 1)
}

function addToCart(): void {
  if (!current.value || props.readOnly || props.busy || !canAdd.value) return
  emit('addToCart', current.value, count.value)
  close()
}

function submit(action: 'buy' | 'use' | 'sell'): void {
  const item = current.value
  if (!item || props.readOnly || props.busy || !valid.value) return
  const payload = { category: item.category, item_id: item.key, count: count.value }
  if (action === 'buy' && canBuy.value) emit('buy', payload)
  else if (action === 'sell' && item.sellable) emit('sell', payload)
  else if (action === 'use' && item.usable) emit('use', payload)
  else return
  close()
}

function buyMore(event: MouseEvent): void {
  if (event.shiftKey) {
    addToCart()
    return
  }
  mode.value = 'buy'
  if (!valid.value) count.value = 1
}
</script>

<template>
  <section class="game-panel" aria-labelledby="inventory-title">
    <div class="item-heading">
      <h2 id="inventory-title">{{ view === 'inventory' ? t('Инвентарь') : t('Магазин') }}</h2>
      <div class="item-search">
        <IonIcon :icon="searchOutline" aria-hidden="true" />
        <input ref="searchInput" v-model="search" type="search" :placeholder="searchLabel" :aria-label="searchLabel"
          autocomplete="off" @keydown.esc.stop.prevent="clearSearch" />
        <button v-if="search" type="button" :aria-label="t('Очистить поиск')" @click="clearSearch">
          <IonIcon :icon="closeCircleOutline" aria-hidden="true" />
        </button>
      </div>
    </div>
    <div class="item-toolbar">
      <div class="item-categories" role="group" :aria-label="t('Категория')">
        <button
          v-for="group in categories" :key="group.key" :value="group.key" type="button" class="item-category"
          :aria-pressed="group.key === selectedCategory.key" @click="selectCategory(group.key)"
        >
          {{ t(group.name) }} <small>{{ group.items.length }}</small>
        </button>
      </div>
      <button
        v-if="!readOnly && !$slots.actions && (view === 'shop' || cartCount)"
        class="nf-button nf-button--secondary cart-trigger" type="button" aria-haspopup="dialog"
        @click="emit('openCart')"
      >
        <IonIcon :icon="cartOutline" aria-hidden="true" />
        {{ t('Корзина') }} <strong v-if="cartCount">{{ cartCount }}</strong>
      </button>
    </div>

    <div v-if="selectedCategory.key === 'Парфюм'" class="perfume-filters" role="group" :aria-label="t('Класс парфюма')">
      <button
        v-for="(label, tier) in tierLabels" :key="tier" :value="tier" type="button"
        :aria-pressed="selectedTier === tier" @click="selectedTier = tier"
      >
        {{ t(label) }} <small>{{ tierCounts[tier] }}</small>
      </button>
    </div>
    <p v-if="!visibleRows.length" class="empty-copy" role="status">
      {{ query ? t('Ничего не найдено') : selectedTier !== 'all' ? t('В этом классе пока нет ароматов.')
        : view === 'inventory' ? t('В этой категории пока нет предметов.') : t('Каталог пуст.') }}
    </p>
    <div v-else class="item-grid game-showcase">
      <article v-for="{ item, tier } in visibleRows" :key="item.id" class="item-card game-tile">
        <button type="button" class="item-details" :value="item.key" aria-haspopup="dialog" @click="open(item)">
          <GameArt :icon="itemIcon(item.key)" />
          <span v-if="view === 'inventory'" class="count-badge game-tile-badge">×{{ item.count }}</span>
          <span v-else-if="item.available_for_level === false" class="game-tile-badge">
            <IonIcon :icon="lockClosedOutline" aria-hidden="true" /> {{ t('Уровень') }} {{ item.level }}
          </span>
          <span v-else-if="cartCapacity(item, inventory) === 0" class="game-tile-badge">{{ t('Лимит') }}</span>
          <span class="game-tile-copy">
            <span v-if="tier" class="perfume-tier" :data-tier="tier">{{ t(tierLabels[tier]) }}</span>
            <span class="game-tile-name">{{ itemName(item) }}</span>
            <span v-if="view === 'inventory'" class="item-summary game-tile-meta">
              <span>{{ summary(item) }}</span>
              <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
            </span>
            <span v-else-if="item.price !== undefined" class="price">
              <GameArt compact icon="coins" /> {{ locale.formatNumber(item.price) }}
              <span class="price-unit">{{ t('монет') }}</span>
            </span>
          </span>
        </button>
        <button
          v-if="view === 'shop' && !readOnly && !$slots.actions && item.buy && item.available_for_level !== false && cartCapacity(item, inventory) !== 0"
          type="button" class="item-add" :class="{ queued: queued(item) }"
          :aria-label="(queued(item) ? t('В корзине') : t('В корзину')) + ' · ' + itemName(item)"
          :disabled="busy || (!queued(item) && !canPurchase(item))" @click="quickAdd(item)"
        >
          <IonIcon :icon="queued(item) ? checkmarkOutline : addOutline" aria-hidden="true" />
        </button>
      </article>
    </div>

    <GameDetailDialog
      v-if="current" class="item-dialog" :title="itemName(current)" :icon="itemIcon(current.key)" @close="close"
    >
      <p class="item-meta">
        {{ t(current.category) }}
        <span v-if="selection?.tier" class="perfume-tier" :data-tier="selection.tier">{{ t(tierLabels[selection.tier]) }}</span>
        <template v-if="current.level && current.level > 1"> · {{ t('Требуемый уровень') }} {{ current.level }}</template>
        · {{ t('В инвентаре') }} {{ owned }}<template v-if="current.maximum_quantity && current.maximum_quantity < 10_000"> / {{ current.maximum_quantity }}</template>
      </p>
      <p v-if="current.description" class="item-description">{{ description(current) }}</p>
      <p v-if="currentPerfume" class="perfume-pyramid">{{ t(currentPerfume.pyramid) }}</p>
      <p v-if="effect" class="item-effect">{{ effect }}</p>
      <p v-if="currentPerfume" class="perfume-rule">
        <strong v-if="strongerPerfume">{{ t('В этом классе уже действует более сильный бонус от «{0}».', { 0: strongerPerfume.key }) }}</strong>
        {{ t('За текст вы получаете лучший бонус к опыту и лучший к монетам в каждом классе. Бонусы разных классов складываются.') }}
      </p>
      <template v-if="!readOnly">
        <div v-if="showQuantity || $slots.actions" class="quantity-row">
          <label for="item-count">{{ t('Количество') }}</label>
          <div class="stepper">
            <button type="button" :aria-label="t('Уменьшить количество')" :disabled="busy || count <= 1" @click="count--">−</button>
            <input id="item-count" v-model.number="count" :disabled="busy" type="number" inputmode="numeric" min="1" :max="maximum" step="1" required />
            <button type="button" :aria-label="t('Увеличить количество')" :disabled="busy || count >= maximum" @click="count++">+</button>
          </div>
        </div>
        <div v-if="$slots.actions" class="item-actions">
          <slot name="actions" :item="current" :quantity="valid ? count : 1" />
        </div>
        <PurchaseConfirmDialog
          v-else-if="mode === 'buy' && current.buy" :item="current" :count="valid ? count : 0"
          :busy="busy" :can-buy="canBuy" :can-add="canAdd" :shortfall="shortfall" :queued="queued(current)"
          :back="view === 'inventory'" @cancel="view === 'inventory' ? mode = 'inventory' : close()"
          @confirm="submit('buy')" @add-to-cart="addToCart"
        />
        <template v-else-if="mode === 'sell' && current.sellable">
          <div v-if="current.sell_price !== undefined && valid" class="quantity-row">
            {{ t('Вы получите') }} <strong>{{ locale.formatNumber(current.sell_price * count) }} {{ t('монет') }}</strong>
          </div>
          <div class="item-actions">
            <button type="button" class="nf-button nf-button--secondary" @click="mode = 'inventory'">{{ t('Назад') }}</button>
            <button type="button" class="nf-button" data-action="confirm-sale" :disabled="busy || !valid" @click="submit('sell')">{{ t('Продать') }}</button>
          </div>
        </template>
        <div v-else-if="view === 'inventory'" class="item-actions">
          <button v-if="current.buy" type="button" class="nf-button nf-button--secondary" :disabled="busy || !canPurchase(current)" @click="buyMore">
            {{ t('Купить') }}
          </button>
          <button v-if="current.sellable" type="button" data-action="sell" class="nf-button nf-button--secondary" :disabled="busy || !valid" @click="mode = 'sell'">
            {{ t('Продать') }}
          </button>
          <button v-if="!hideFreeze && isFreeze(current)" type="button" class="nf-button" :disabled="busy || !owned" @click="close(); emit('freeze')">
            {{ t('Выбрать серию') }}
          </button>
          <button v-else-if="current.usable && !isFreeze(current)" type="button" data-action="use" class="nf-button" :disabled="busy || !valid" @click="submit('use')">
            {{ current.key === 'Лотерейный билет' ? t('Разыграть') : t('Использовать') }}
          </button>
        </div>
      </template>
    </GameDetailDialog>
  </section>
</template>

<style scoped>
.game-panel {
  padding: clamp(.6rem, 2vw, var(--nf-space-5));
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
}
#inventory-title { margin: 0; font-size: 1.3rem; }
.item-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nf-space-3);
  margin-bottom: var(--nf-space-3);
}
.item-search {
  display: flex;
  align-items: center;
  gap: var(--nf-space-2);
  width: min(100%, 22rem);
  min-height: 2.75rem;
  padding: 0 .25rem 0 .8rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-text-muted);
}
.item-search:focus-within { border-color: var(--nf-color-primary); box-shadow: 0 0 0 3px var(--nf-color-primary-soft); }
.item-search input {
  min-width: 0;
  flex: 1;
  padding: .5rem 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--nf-color-text);
  font: inherit;
}
.item-search input::-webkit-search-cancel-button { display: none; }
.item-search button {
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  font-size: 1.2rem;
  cursor: pointer;
}
.item-search button:hover { color: var(--nf-color-text); }
.item-search button:focus-visible { outline: 2px solid var(--nf-color-focus); }
.item-toolbar, .item-categories, .item-actions, .quantity-row, .cart-trigger, .item-summary, .price {
  display: flex;
  align-items: center;
  gap: .55rem;
}
.item-toolbar, .item-categories, .item-actions, .quantity-row { flex-wrap: wrap; }
.item-toolbar, .quantity-row, .item-summary { justify-content: space-between; }
.item-toolbar { margin-bottom: var(--nf-space-4); }
.item-categories { column-gap: 1rem; }
.item-category, .item-details, .item-add { cursor: pointer; border: 0; }
.item-category:focus-visible, .item-details:focus-visible, .item-add:focus-visible { outline: 3px solid var(--nf-color-focus); }
.item-category {
  padding: .6rem 0;
  color: var(--nf-color-text-muted);
  font-size: .9rem;
  font-weight: 650;
  background: transparent;
  border-bottom: 3px solid transparent;
}
.item-category[aria-pressed="true"] { border-color: var(--nf-color-primary); color: var(--nf-color-text); }
.item-category small { margin-left: .2rem; color: var(--nf-color-text-muted); font-weight: 450; }
.perfume-filters { display: flex; flex-wrap: wrap; gap: .35rem; margin-bottom: var(--nf-space-4); }
.perfume-filters button {
  min-height: 2rem;
  padding: .3rem .65rem;
  border: 1px solid var(--nf-color-border);
  border-radius: 2rem;
  background: transparent;
  color: var(--nf-color-text);
  font-size: .84rem;
  font-weight: 600;
  cursor: pointer;
}
.perfume-filters button:hover { border-color: var(--nf-color-primary); }
.perfume-filters button[aria-pressed="true"] {
  background: var(--nf-color-primary-soft);
  border-color: var(--nf-color-primary);
}
.perfume-filters button:focus-visible { outline: 3px solid var(--nf-color-focus); outline-offset: 2px; }
.perfume-filters small { margin-left: .2rem; font-size: .8rem; font-variant-numeric: tabular-nums; }
.perfume-tier {
  --tier-color: var(--nf-color-accent);
  display: inline-flex;
  align-self: flex-start;
  padding: .14rem .45rem;
  border-radius: var(--nf-radius-sm);
  background: color-mix(in srgb, var(--tier-color) 14%, var(--nf-color-surface));
  color: var(--nf-color-text);
  font-size: .75rem;
  font-weight: 650;
}
.perfume-tier[data-tier="luxury"] { --tier-color: #da991c; }
.perfume-tier[data-tier="niche"] { --tier-color: #9c76ed; }
.item-meta .perfume-tier { margin-left: .35rem; }
.perfume-rule { font-size: .86rem; line-height: 1.45; color: var(--nf-color-text-muted); }
.perfume-rule strong { display: block; color: var(--nf-color-text); margin-bottom: .35rem; }
.cart-trigger ion-icon { font-size: 1.2rem; }
.cart-trigger strong { color: var(--nf-color-primary); font-variant-numeric: tabular-nums; }
.item-details {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-self: stretch;
  min-width: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  border-radius: inherit;
  font: inherit;
  line-height: 1.35;
}
.item-details .game-tile-copy { align-self: stretch; }
.item-summary, .price { margin-top: auto; padding-top: .55rem; }
.item-summary > span {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.item-summary ion-icon { flex: none; }
.price { min-height: 2.4rem; padding-right: 2rem; gap: .25rem; font-weight: 750; overflow-wrap: anywhere; }
.price-unit { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.item-add {
  position: absolute;
  right: .6rem;
  bottom: .55rem;
  width: 2rem;
  height: 2rem;
  display: grid;
  place-items: center;
  border-radius: 50%;
  font-size: 1.25rem;
  color: var(--nf-color-primary);
  background: color-mix(in srgb, var(--nf-color-primary) 12%, var(--nf-color-surface-raised));
}
.item-add.queued { color: var(--nf-color-accent); background: color-mix(in srgb, currentColor 12%, transparent); }
.item-add:disabled { opacity: .5; }
.item-meta, .empty-copy { color: var(--nf-color-text-muted); font-size: .88rem; }
.item-description { white-space: pre-line; }
.perfume-pyramid {
  white-space: pre-line;
  color: var(--nf-color-text-muted);
  font-size: .88rem;
  line-height: 1.5;
}
.item-effect { color: var(--nf-color-accent); font-weight: 650; }
.quantity-row { margin: .85rem 0; }
.stepper {
  display: flex;
  align-items: center;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  overflow: hidden;
}
.stepper button, .stepper input {
  border: 0;
  padding: .5rem;
  background: transparent;
  color: var(--nf-color-text);
  height: 2.35rem;
  text-align: center;
}
.stepper input { width: 4rem; appearance: textfield; }
.stepper input::-webkit-inner-spin-button { appearance: none; }
.stepper input:invalid { outline: 1px solid var(--nf-color-danger); }
.stepper button { width: 2.35rem; background: var(--nf-color-surface-muted); font-size: 1.25rem; }
.stepper button:disabled { opacity: .45; }
.item-actions { justify-content: flex-end; }
@media (max-height: 40rem) {
  .item-dialog :deep(.game-detail-art) { --game-art-size: 4.5rem; margin-bottom: .6rem; }
  .item-description, .item-effect, .item-meta { margin: .6rem 0; }
}
</style>
