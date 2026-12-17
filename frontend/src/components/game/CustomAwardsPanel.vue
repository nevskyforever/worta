<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { CustomAward, CustomAwardsState } from '@/types/game'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import { awardIcons, awardLabels } from './gameArt'
import { useAwardAppearance } from './awardAppearance'

const props = defineProps<{ awards: CustomAwardsState; busy: boolean; error?: string }>()
const emit = defineEmits<{
  create: [name: string, price: number, applyInflation: boolean]
  update: [awardId: string, name: string, price: number, applyInflation: boolean]
  remove: [awardId: string]
  buy: [awardId: string, count: number]
  sell: [awardId: string, count: number]
  use: [awardId: string, count: number]
}>()
const locale = useLocaleStore()
const t = locale.translate
const notifications = useNotificationsStore()
const { iconFor, setIcon } = useAwardAppearance(
  () => props.awards.items.map(row => row.id),
  () => notifications.error(t('Не удалось сохранить значок награды.')),
)
const view = ref<'create' | 'edit' | 'detail' | null>(null)
const selectedId = ref<string | null>(null)
const selected = computed(() => props.awards.items.find(row => row.id === selectedId.value))
const count = ref(1)
const validCount = computed(() => Number.isInteger(count.value) && count.value > 0 && count.value <= 1000)
const name = ref('')
const price = ref(100)
const inflation = ref(false)
const icon = ref<typeof awardIcons[number]>('cup')
const submitted = ref(false)
const saving = computed(() => props.busy && submitted.value && !props.error)
const valid = computed(() => name.value.trim() && Number.isFinite(price.value) && price.value > 0)

function close() {
  view.value = null
  selectedId.value = null
  submitted.value = false
}

function open(award: CustomAward) {
  selectedId.value = award.id
  count.value = 1
  view.value = 'detail'
}

function edit(award?: CustomAward) {
  selectedId.value = award?.id ?? null
  name.value = award?.name ?? ''
  price.value = award?.base_price ?? 100
  inflation.value = award?.apply_inflation ?? false
  icon.value = award ? iconFor(award.id) : 'cup'
  view.value = award ? 'edit' : 'create'
}

function matches(row: CustomAward) {
  return row.name === name.value.trim() && row.base_price === price.value && row.apply_inflation === inflation.value
}

function save() {
  if (props.busy || !valid.value) return
  const row = selected.value
  if (view.value === 'edit' && row && matches(row)) {
    // Changing only the artwork must never trigger a game transaction.
    void setIcon(row.id, icon.value)
    close()
    return
  }
  submitted.value = true
  if (view.value === 'create') emit('create', name.value.trim(), price.value, inflation.value)
  else if (row) emit('update', row.id, name.value.trim(), price.value, inflation.value)
}

// Only associate an illustration with a confirmed award ID. A failed operation
// leaves the form intact, including the choice of icon.
watch(() => props.awards.items, (items, previous) => {
  if (selectedId.value && !selected.value) {
    void setIcon(selectedId.value, 'cup')
    close()
    return
  }
  if (!submitted.value) return
  const row = view.value === 'create'
    ? items.find(item => !previous.some(old => old.id === item.id) && matches(item))
    : selected.value
  if (!row || !matches(row)) return
  void setIcon(row.id, icon.value)
  close()
})
watch(() => props.busy, busy => { if (!busy) submitted.value = false }, { flush: 'post' })

function trade(action: 'buy' | 'use' | 'sell') {
  const row = selected.value
  if (!row || !validCount.value || props.busy) return
  if (action === 'buy' && row.available_in_shop && row.can_buy) emit('buy', row.id, count.value)
  else if (action === 'sell' && row.sellable && count.value <= row.count) emit('sell', row.id, count.value)
  else if (action === 'use' && row.usable && count.value <= row.count) emit('use', row.id, count.value)
  else return
  close()
}

function remove(awardId: string) {
  if (window.confirm(t('Удалить награду из магазина? Купленные экземпляры сохранятся.'))) {
    emit('remove', awardId)
  }
}
</script>

<template>
  <div class="award-toolbar">
    <slot />
    <button class="nf-button award-create" type="button" :disabled="busy" @click="edit()">
      <span aria-hidden="true">+</span> {{ t('Создать награду') }}
    </button>
  </div>
  <p v-if="!awards.items.length" class="empty-copy">
    {{ t('Создайте личную награду — например, прогулку или любимый десерт.') }}
  </p>
  <div v-else class="award-grid game-showcase">
    <button v-for="award in awards.items" :key="award.id" type="button" class="award-card game-tile"
      aria-haspopup="dialog" @click="open(award)">
      <GameArt :icon="iconFor(award.id)" />
      <span class="game-tile-badge">×{{ locale.formatNumber(award.count) }}</span>
      <span class="game-tile-copy">
        <strong class="game-tile-name">{{ award.name }}</strong>
        <span class="award-price">
          <GameArt compact icon="coins" />
          {{ locale.formatNumber(award.price) }} {{ t('монет') }}
        </span>
      </span>
    </button>
  </div>
  <GameDetailDialog v-if="view === 'detail' && selected" :icon="iconFor(selected.id)"
    :title="selected.name" @close="close">
    <p v-if="error" role="alert">{{ error }}</p>
    <p class="award-info">{{ t(selected.description) }}</p>
    <div class="award-row">
      <strong>×{{ locale.formatNumber(selected.count) }}</strong>
      <span class="award-price"><GameArt compact icon="coins" />
        {{ locale.formatNumber(selected.price) }} {{ t('монет') }}
      </span>
    </div>
    <label class="award-row count-field">
      <span>{{ t('Количество для действия') }}</span>
      <input v-model.number="count" type="number" min="1" max="1000" step="1" :disabled="busy" />
    </label>
    <div class="award-actions">
      <button v-if="selected.available_in_shop" class="nf-button award-buy" type="button"
        :disabled="busy || !validCount || !selected.can_buy" @click="trade('buy')">{{ t('Купить') }}</button>
      <button v-if="selected.count && selected.usable" class="nf-button nf-button--secondary award-use" type="button"
        :disabled="busy || !validCount || count > selected.count" @click="trade('use')">{{ t('Использовать') }}</button>
      <button v-if="selected.sellable && selected.count" class="nf-button nf-button--secondary award-sell" type="button"
        :disabled="busy || !validCount || count > selected.count" @click="trade('sell')">{{ t('Продать') }}</button>
    </div>
    <div class="award-actions">
      <button class="nf-button nf-button--quiet award-edit" type="button" :disabled="busy" @click="edit(selected)">{{ t('Изменить') }}</button>
      <button v-if="selected.available_in_shop" class="nf-button danger-button" type="button"
        :disabled="busy" @click="remove(selected.id)">{{ t('Удалить') }}</button>
    </div>
  </GameDetailDialog>
  <GameDetailDialog v-else-if="view === 'create' || view === 'edit'" class="award-editor"
    :title="view === 'create' ? t('Создать награду') : t('Изменить')" :busy="saving" @close="close">
    <form class="award-form" @submit.prevent="save">
      <p v-if="error" role="alert">{{ error }}</p>
      <label>
        {{ t('Название награды') }}
        <input v-model="name" maxlength="200" required :disabled="busy" />
      </label>
      <fieldset :disabled="busy">
        <legend>{{ t('Значок награды') }}</legend>
        <div class="award-palette">
          <button v-for="key in awardIcons" :key="key" type="button"
            :aria-label="t(awardLabels[key])" :title="t(awardLabels[key])" :aria-pressed="icon === key"
            @click="icon = key"><GameArt :icon="key" compact /></button>
        </div>
        <small>{{ t('Значок сохраняется только на этом устройстве.') }}</small>
      </fieldset>
      <div class="award-row">
        <label>
          {{ t('Базовая цена') }}
          <input v-model.number="price" type="number" min="0.1" step="0.1" required :disabled="busy" />
        </label>
        <label class="inflation-field">
          <input v-model="inflation" type="checkbox" :disabled="busy" />
          {{ t('Применить инфляцию') }}
        </label>
      </div>
      <div class="award-actions">
        <button class="nf-button nf-button--secondary" type="button" :disabled="saving" @click="close">{{ t('Отмена') }}</button>
        <button class="nf-button" type="submit" :disabled="busy || !valid">
          {{ view === 'create' ? t('Создать награду') : t('Сохранить') }}
        </button>
      </div>
    </form>
  </GameDetailDialog>
</template>

<style scoped>
.award-toolbar { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; justify-content: space-between; }
.award-grid { margin-top: 1rem; }
.award-price { display: flex; align-items: center; gap: .35rem; margin-top: auto; font-size: .9rem; font-weight: 650; }
.award-price .game-art { --game-art-size: 1.25rem; }
[role="alert"] { color: var(--nf-color-danger); margin: 0; }
.award-info, .empty-copy, .award-form small { color: var(--nf-color-text-muted); }
.award-form { display: grid; gap: 1rem; font-size: .9rem; }
.award-form label { display: grid; gap: .4rem; min-width: 0; font-weight: 600; }
.award-form .inflation-field { display: flex; align-items: center; font-weight: 400; }
.award-row, .award-actions { display: flex; gap: .65rem; align-items: center; justify-content: space-between; }
.award-row { margin: .75rem 0; }
.award-form .award-row { flex-wrap: wrap; margin: 0; }
.award-row label { flex: 1 1 9rem; }
.award-actions { flex-wrap: wrap; }
.award-actions + .award-actions { margin-top: .6rem; }
.award-actions .nf-button { flex: 1 1 auto; }
.award-actions .danger-button { color: var(--nf-color-danger); background: transparent; border-color: var(--nf-color-border); }
input:not([type="checkbox"]) {
  width: 100%; min-width: 0; box-sizing: border-box; padding: .6rem;
  font: inherit; color: var(--nf-color-text); background: var(--nf-color-surface-muted);
  border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm);
}
.count-field input[type="number"] { width: 6rem; }
.game-detail.award-editor { width: 39rem; }
.award-form fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
.award-form legend { font-weight: 600; padding: 0; }
.award-palette { display: grid; grid-template-columns: repeat(auto-fit, minmax(2.9rem, 1fr)); gap: .3rem; margin: .5rem 0; }
.award-palette button {
  display: grid; place-items: center; border: 2px solid transparent; border-radius: var(--nf-radius-sm);
  padding: .25rem 0; cursor: pointer; background: var(--nf-color-surface-muted);
}
.award-palette .game-art { --game-art-size: 2.25rem; }
.award-palette button:hover { background: var(--nf-color-primary-soft); }
.award-palette button[aria-pressed="true"] {
  border-color: var(--nf-color-primary); background: var(--nf-color-primary-soft);
}
.award-palette button[aria-pressed="true"]::before,
.award-palette button[aria-pressed="true"]::after { content: none; }
@media (min-width: 39rem) {
  .award-palette { grid-template-columns: repeat(11, minmax(0, 1fr)); }
}
</style>
