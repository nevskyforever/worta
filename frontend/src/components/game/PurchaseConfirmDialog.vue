<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'
import type { GameItem } from '@/types/game'
import GameArt from './GameArt.vue'

defineProps<{
  item: GameItem
  count: number
  busy: boolean
  canBuy: boolean
  canAdd: boolean
  back: boolean
  queued: number
  shortfall: number
}>()
const emit = defineEmits<{ confirm: []; cancel: []; addToCart: [] }>()
const locale = useLocaleStore()
const t = locale.translate
</script>

<template>
  <!-- Keep the confirmation in the item dialog so there is only one focus trap. -->
  <section class="purchase-confirm" :aria-label="t('Подтверждение покупки')">
    <div v-if="item.price !== undefined" class="purchase-confirm__total">
      {{ t(count > 1 ? 'Итого' : 'Стоимость') }}
      <strong><GameArt compact icon="coins" /> {{ locale.formatNumber(item.price * (count || 1)) }} {{ t('монет') }}</strong>
    </div>
    <p v-if="queued">{{ t('В корзине') }} · {{ queued }}</p>
    <p v-if="shortfall" class="shortfall">{{ t('Не хватает') }} · {{ locale.formatNumber(shortfall) }} {{ t('монет') }}</p>
    <div class="purchase-confirm__actions">
      <button class="nf-button nf-button--quiet" type="button" @click="emit('cancel')">
        {{ t(back ? 'Назад' : 'Отмена') }}
      </button>
      <button class="nf-button nf-button--secondary" type="button" :disabled="busy || !canAdd" @click="emit('addToCart')">
        {{ t('В корзину') }}
      </button>
      <button class="nf-button" type="button" :disabled="busy || !canBuy" @click="$event.shiftKey ? canAdd && emit('addToCart') : emit('confirm')">
        {{ t('Купить') }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.purchase-confirm__total, .purchase-confirm__total strong, .purchase-confirm__actions {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
  align-items: center;
}
.purchase-confirm__total { justify-content: space-between; font-variant-numeric: tabular-nums; }
.purchase-confirm__actions { justify-content: flex-end; margin-top: 1rem; }
.shortfall { color: var(--nf-color-danger); }
</style>
