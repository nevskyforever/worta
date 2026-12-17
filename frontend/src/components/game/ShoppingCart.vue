<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { cartOutline, trashOutline } from 'ionicons/icons'
import { computed, ref } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import { coinShortfall, type CartEntry } from '@/utils/gameCart'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import { gameLabel, itemIcon } from './gameArt'

export interface CartLine extends CartEntry { maximumCount?: number | null }
const props = defineProps<{
  lines: CartLine[]
  coins: number
  canOpenCredit: boolean
  creditAllowed: boolean
  busy: boolean
  floating?: boolean
}>()
const emit = defineEmits<{
  change: [itemId: string, count: number]
  remove: [itemId: string]
  clear: []
  checkout: [useCredit: boolean, days: number]
}>()
const locale = useLocaleStore()
const t = locale.translate
const expanded = ref(false)
const creditDays = ref(30)
const term = ref<HTMLInputElement | null>(null)
const total = computed(() => props.lines.reduce((sum, line) => sum + (line.item.price ?? 0) * line.count, 0))
const shortfall = computed(() => coinShortfall(total.value, props.coins))
const credit = computed(() => props.canOpenCredit && props.creditAllowed)

defineExpose({ open: () => { expanded.value = true } })

function lineName(line: CartLine): string {
  return line.item.known === false ? line.item.name : gameLabel(t(line.item.name))
}

function setQuantity(line: CartLine, event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) return
  const input = event.target
  if (input.validity.valid && Number.isSafeInteger(input.valueAsNumber)) emit('change', line.item.id, input.valueAsNumber)
  else input.value = String(line.count)
}

function checkout(): void {
  if (props.busy || !props.lines.length) return
  const useCredit = shortfall.value > 0
  if (useCredit && (!credit.value || !term.value?.reportValidity())) return
  expanded.value = false
  emit('checkout', useCredit, term.value?.valueAsNumber ?? creditDays.value)
}
</script>

<template>
  <button
    v-if="floating && lines.length && !expanded" class="shopping-cart nf-button" type="button"
    aria-haspopup="dialog" @click="expanded = true"
  >
    <IonIcon :icon="cartOutline" aria-hidden="true" />
    {{ t('Корзина') }} · {{ locale.formatNumber(total) }} {{ t('монет') }}
  </button>

  <GameDetailDialog v-if="expanded" class="shopping-cart" :title="t('Корзина')" @close="expanded = false">
    <p v-if="!lines.length">{{ t('Корзина пуста.') }}</p>
    <template v-else>
      <ul class="shopping-cart__lines">
        <li v-for="line in lines" :key="line.item.id">
          <GameArt compact :icon="itemIcon(line.item.key)" />
          <div class="shopping-cart__line">
            <div class="cart-row">
              <strong>{{ lineName(line) }}</strong>
              <button type="button" :disabled="busy" :aria-label="t('Удалить') + ' · ' + lineName(line)" @click="emit('remove', line.item.id)">
                <IonIcon :icon="trashOutline" aria-hidden="true" />
              </button>
            </div>
            <div class="cart-row">
              <div class="cart-quantity">
                <button
                  type="button" :disabled="busy || line.count <= 1"
                  :aria-label="t('Уменьшить количество') + ' · ' + lineName(line)"
                  @click="emit('change', line.item.id, line.count - 1)"
                >−</button>
                <input
                  :value="line.count" type="number" step="1" min="1" :max="line.maximumCount ?? undefined"
                  inputmode="numeric" required :disabled="busy" :aria-label="t('Количество') + ' · ' + lineName(line)"
                  @change="setQuantity(line, $event)"
                />
                <button
                  type="button" :disabled="busy || (line.maximumCount != null && line.count >= line.maximumCount)"
                  :aria-label="t('Увеличить количество') + ' · ' + lineName(line)"
                  @click="emit('change', line.item.id, line.count + 1)"
                >+</button>
              </div>
              <span class="line-price"><GameArt compact icon="coins" /> {{ locale.formatNumber((line.item.price ?? 0) * line.count) }}</span>
            </div>
          </div>
        </li>
      </ul>
      <div class="cart-row">
        {{ t('Итого') }}
        <strong>{{ locale.formatNumber(total) }} {{ t('монет') }}</strong>
      </div>
      <p v-if="shortfall" class="cart-shortfall">{{ t('Не хватает') }} · {{ locale.formatNumber(shortfall) }} {{ t('монет') }}</p>
      <p v-if="shortfall && !creditAllowed" class="cart-shortfall">{{ t('В корзине есть товары, недоступные для кредита.') }}</p>
      <label v-if="shortfall && credit" class="cart-row">
        {{ t('Срок кредита, дней') }}
        <input ref="term" v-model.number="creditDays" class="credit-term" required type="number" min="1" max="3650" :disabled="busy" />
      </label>
    </template>
    <div class="shopping-cart__actions">
      <button v-if="lines.length" type="button" class="nf-button nf-button--quiet" :disabled="busy" @click="emit('clear')">
        {{ t('Очистить') }}
      </button>
      <button type="button" class="nf-button nf-button--secondary" @click="expanded = false">{{ t('Продолжить выбор') }}</button>
      <button v-if="lines.length" type="button" class="nf-button" :disabled="busy || (!!shortfall && !credit)" @click="checkout">
        {{ t(shortfall ? 'Оформить кредит и купить' : 'Оформить покупку') }}
      </button>
    </div>
  </GameDetailDialog>
</template>

<style scoped>
button.shopping-cart {
  position: fixed;
  z-index: 20;
  right: 1.25rem;
  bottom: 1.25rem;
  max-width: calc(100% - 2.5rem);
  box-shadow: var(--nf-shadow-card);
}
.shopping-cart__lines { padding: 0; margin: 0 0 1rem; list-style: none; }
.shopping-cart__lines li, .cart-row, .cart-quantity, .line-price, .shopping-cart__actions {
  display: flex;
  align-items: center;
  font-variant-numeric: tabular-nums;
}
.shopping-cart__lines li { gap: .7rem; padding: .6rem 0; border-bottom: 1px solid var(--nf-color-border); }
.shopping-cart__lines li > :first-child { --game-art-size: 3.4rem; flex: none; }
.shopping-cart__line { flex: 1; min-width: 0; }
.cart-row { flex-wrap: wrap; justify-content: space-between; gap: .4rem; margin-bottom: .3rem; }
.cart-row strong { overflow-wrap: anywhere; }
.cart-row button, .cart-row input {
  border: none;
  border-radius: var(--nf-radius-sm);
  padding: .4rem;
  min-height: 2rem;
  color: inherit;
  background: transparent;
  text-align: center;
}
.cart-row button { min-width: 2rem; font-size: 1.1rem; }
.cart-row button:disabled { opacity: .4; }
.cart-quantity, .cart-row .credit-term { border-radius: var(--nf-radius-sm); border: 1px solid var(--nf-color-border); }
.cart-quantity input { width: 4rem; appearance: textfield; }
.cart-quantity input::-webkit-inner-spin-button { appearance: none; }
.cart-row .credit-term { width: 7rem; }
.line-price { gap: .25rem; font-weight: 650; }
.cart-shortfall { color: var(--nf-color-danger); }
.shopping-cart__actions { justify-content: flex-end; flex-wrap: wrap; gap: .5rem; margin-top: 1rem; }
@media (max-width: 61.99rem) {
  button.shopping-cart { bottom: calc(4.5rem + env(safe-area-inset-bottom)); }
}
@media (max-width: 40rem) {
  dialog.shopping-cart {
    margin-bottom: calc(4.75rem + env(safe-area-inset-bottom));
    max-height: calc(100dvh - 5.75rem - env(safe-area-inset-bottom) - env(safe-area-inset-top));
  }
}
@media (max-width: 26rem) {
  .shopping-cart__lines li > :first-child { --game-art-size: 2rem; }
}
</style>
