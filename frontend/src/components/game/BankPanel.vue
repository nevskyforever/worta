<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { calculatorOutline, calendarOutline, cardOutline, lockClosedOutline, refreshOutline, ribbonOutline, trendingUpOutline, walletOutline } from 'ionicons/icons'
import { computed, ref, useId, watch } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import type { BankProductRequest, BankState, GameCommandResponse } from '@/types/game'
import GameArt from './GameArt.vue'

const props = defineProps<{
  bank: BankState
  preview: GameCommandResponse['result']
  busy: boolean
}>()

const emit = defineEmits<{
  preview: [payload: BankProductRequest]
  openCredit: [amount: number, days: number]
  openDeposit: [amount: number, days: number, allowInterestWithdrawal: boolean]
  process: []
  payCredit: []
  partialRepay: [amount: number]
  repayCredit: []
  topUpDeposit: [amount: number]
  withdrawDeposit: [allowEarly: boolean]
  withdrawInterest: []
}>()

const locale = useLocaleStore()
const t = locale.translate
const productGroup = useId()
const productType = ref<'credit' | 'deposit'>('deposit')
const amount = ref(100)
const days = ref(7)
const allowInterestWithdrawal = ref(false)
const repaymentAmount = ref(50)
const topUpAmount = ref(50)
const previewState = ref<'idle' | 'pending' | 'ready'>('idle')

// A Desktop preview can arrive after the user edits the terms.
watch([productType, amount, days, allowInterestWithdrawal], () => { previewState.value = 'idle' })
watch(() => props.preview, result => {
  previewState.value = result && previewState.value === 'pending' ? 'ready' : 'idle'
})

const validProduct = computed(() => amount.value > 0 && days.value > 0 && days.value <= 3_650)

function requestPreview(): void {
  previewState.value = 'pending'
  emit('preview', {
    product_type: productType.value,
    amount: amount.value,
    days: Math.floor(days.value),
    allow_interest_withdrawal: productType.value === 'deposit' && allowInterestWithdrawal.value,
  })
}

function openProduct(): void {
  if (props.busy || !validProduct.value) return
  if (productType.value === 'credit') {
    if (props.bank.can_open_credit) emit('openCredit', amount.value, Math.floor(days.value))
  } else if (props.bank.can_open_deposit) {
    emit('openDeposit', amount.value, Math.floor(days.value), allowInterestWithdrawal.value)
  }
}

function previewNumber(key: string): number | null {
  const value = props.preview?.[key]
  return typeof value === 'number' ? value : null
}

function confirmFullRepayment(): void {
  if (window.confirm(t('Полностью погасить активный кредит?'))) emit('repayCredit')
}

function confirmEarlyWithdrawal(): void {
  if (window.confirm(t('Забрать вклад досрочно? Начисленные проценты могут быть потеряны.'))) {
    emit('withdrawDeposit', true)
  }
}
</script>

<template>
  <div class="bank-panel">
    <header class="bank-hero">
      <img class="bank-safe" src="@/assets/game/bank-safe.webp" alt="" width="160" height="160" />
      <div class="bank-heading">
        <p>{{ t('Личные цели и экономика') }}</p>
        <h2 id="rewards-bank-title">{{ t('Банк') }}</h2>
      </div>
      <button class="nf-button process-button" type="button" :disabled="busy" @click="emit('process')">
        <IonIcon :icon="refreshOutline" aria-hidden="true" />
        {{ t('Проверить банковские события') }}
      </button>
      <dl class="bank-summary">
        <div>
          <dt><IonIcon :icon="ribbonOutline" aria-hidden="true" />{{ t('Кредитный рейтинг') }}</dt>
          <dd>{{ bank.credit_score ?? '—' }}</dd>
        </div>
        <div>
          <dt><IonIcon :icon="walletOutline" aria-hidden="true" />{{ t('Кредитный лимит') }}</dt>
          <dd>{{ bank.credit_limit === undefined ? '—' : locale.formatNumber(bank.credit_limit) }}</dd>
        </div>
        <div>
          <dt><IonIcon :icon="cardOutline" aria-hidden="true" />{{ t('Ставка кредита') }}</dt>
          <dd>{{ bank.credit_rate === undefined ? '—' : `${locale.formatNumber(bank.credit_rate)}%` }}</dd>
        </div>
        <div>
          <dt><IonIcon :icon="trendingUpOutline" aria-hidden="true" />{{ t('Ставка вклада') }}</dt>
          <dd>{{ bank.deposit_rate === undefined ? '—' : `${locale.formatNumber(bank.deposit_rate, 3)}%` }}</dd>
        </div>
      </dl>
    </header>

    <div class="bank-products">
      <article v-if="bank.credit" class="product-card credit">
        <header>
          <GameArt icon="scroll" compact />
          <h3>{{ t('Активный кредит') }}</h3>
          <span>{{ t(bank.credit.status) }}</span>
        </header>
        <dl>
          <div><dt>{{ t('Остаток') }}</dt><dd>{{ locale.formatNumber(bank.credit.remaining) }}</dd></div>
          <div><dt>{{ t('Ежедневный платёж') }}</dt><dd>{{ locale.formatNumber(bank.credit.daily_payment) }}</dd></div>
          <div><dt>{{ t('Дата возврата') }}</dt><dd>{{ locale.formatDate(bank.credit.return_date) }}</dd></div>
          <div :class="{ overdue: bank.credit.overdue_days > 0 }">
            <dt>{{ t('Просрочка, дней') }}</dt><dd>{{ bank.credit.overdue_days }}</dd>
          </div>
        </dl>
        <div class="amount-action">
          <label>
            <span>{{ t('Сумма частичного погашения') }}</span>
            <span class="bank-input">
              <GameArt icon="coins" compact />
              <input v-model.number="repaymentAmount" type="number" min="0.1" step="0.1" />
            </span>
          </label>
          <button class="nf-button nf-button--secondary" type="button" :disabled="busy || repaymentAmount <= 0"
            @click="emit('partialRepay', repaymentAmount)">
            {{ t('Погасить частично') }}
          </button>
        </div>
        <div class="button-row">
          <button class="nf-button primary-action" type="button" :disabled="busy" @click="emit('payCredit')">
            {{ t('Внести платёж') }}
          </button>
          <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="confirmFullRepayment">
            {{ t('Погасить полностью') }}
          </button>
        </div>
      </article>

      <article v-if="bank.deposit" class="product-card deposit">
        <header>
          <GameArt icon="chest" compact />
          <h3>{{ t('Активный вклад') }}</h3>
          <span>{{ t(bank.deposit.status) }}</span>
        </header>
        <dl>
          <div><dt>{{ t('Основная сумма') }}</dt><dd>{{ locale.formatNumber(bank.deposit.principal) }}</dd></div>
          <div><dt>{{ t('Начисленные проценты') }}</dt><dd>{{ locale.formatNumber(bank.deposit.interest) }}</dd></div>
          <div><dt>{{ t('Доступные проценты') }}</dt><dd>{{ locale.formatNumber(bank.deposit.available_interest) }}</dd></div>
          <div><dt>{{ t('Дата возврата') }}</dt><dd>{{ locale.formatDate(bank.deposit.return_date) }}</dd></div>
        </dl>
        <div v-if="!bank.deposit.legacy" class="amount-action">
          <label>
            <span>{{ t('Сумма пополнения') }}</span>
            <span class="bank-input">
              <GameArt icon="coins" compact />
              <input v-model.number="topUpAmount" type="number" min="0.1" step="0.1" />
            </span>
          </label>
          <button class="nf-button primary-action" type="button" :disabled="busy || topUpAmount <= 0"
            @click="emit('topUpDeposit', topUpAmount)">
            {{ t('Пополнить') }}
          </button>
        </div>
        <div class="button-row">
          <button v-if="bank.deposit.allow_interest_withdrawal" class="nf-button nf-button--secondary" type="button"
            :disabled="busy || bank.deposit.available_interest <= 0" @click="emit('withdrawInterest')">
            {{ t('Вывести проценты') }}
          </button>
          <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="emit('withdrawDeposit', false)">
            {{ t('Забрать в срок') }}
          </button>
          <button class="nf-button danger-button" type="button" :disabled="busy" @click="confirmEarlyWithdrawal">
            {{ t('Забрать досрочно') }}
          </button>
        </div>
      </article>

      <form v-if="!bank.deposit?.legacy && (!bank.credit || !bank.deposit)"
        class="bank-form" :class="productType" @submit.prevent="openProduct">
        <div class="bank-fields">
          <fieldset>
            <legend>{{ t('Продукт') }}</legend>
            <div class="product-options">
              <label class="deposit" :class="{ selected: productType === 'deposit', unavailable: !bank.can_open_deposit }">
                <input v-model="productType" type="radio" :name="productGroup" value="deposit" :disabled="!bank.can_open_deposit" />
                <GameArt icon="chest" compact />
                <span>{{ t('Вклад') }}</span>
                <IonIcon v-if="!bank.can_open_deposit" :icon="lockClosedOutline" aria-hidden="true" />
              </label>
              <label class="credit" :class="{ selected: productType === 'credit', unavailable: !bank.can_open_credit }">
                <input v-model="productType" type="radio" :name="productGroup" value="credit" :disabled="!bank.can_open_credit" />
                <GameArt icon="scroll" compact />
                <span>{{ t('Кредит') }}</span>
                <IonIcon v-if="!bank.can_open_credit" :icon="lockClosedOutline" aria-hidden="true" />
              </label>
            </div>
          </fieldset>
          <label>
            <span>{{ t('Сумма') }}</span>
            <span class="bank-input">
              <GameArt icon="coins" compact />
              <input v-model.number="amount" type="number" min="0.1" step="0.1" />
            </span>
          </label>
          <label>
            <span>{{ t('Срок, дней') }}</span>
            <span class="bank-input">
              <IonIcon :icon="calendarOutline" aria-hidden="true" />
              <input v-model.number="days" type="number" min="1" max="3650" step="1" />
            </span>
          </label>
        </div>
        <div class="bank-form-footer">
          <label v-if="productType === 'deposit'" class="checkbox-label">
            <input v-model="allowInterestWithdrawal" type="checkbox" />
            <span>{{ t('Разрешить вывод процентов') }}</span>
          </label>
          <div class="button-row bank-form-actions">
            <button class="nf-button nf-button--secondary" type="button" :disabled="busy || !validProduct"
              @click="requestPreview">
              <IonIcon :icon="calculatorOutline" aria-hidden="true" />
              {{ t('Рассчитать') }}
            </button>
            <button class="nf-button primary-action" type="submit"
              :disabled="busy || !validProduct || (productType === 'credit' ? !bank.can_open_credit : !bank.can_open_deposit)">
              {{ productType === 'credit' ? t('Открыть кредит') : t('Открыть вклад') }}
            </button>
          </div>
        </div>
      </form>
    </div>

    <article v-if="preview && previewState === 'ready'" class="preview-card" aria-live="polite">
      <h3>{{ t('Предварительный расчёт') }}</h3>
      <dl>
        <div><dt>{{ t('Сумма') }}</dt><dd>{{ locale.formatNumber(previewNumber('amount') ?? 0) }}</dd></div>
        <div><dt>{{ t('Ставка') }}</dt><dd>{{ locale.formatNumber(previewNumber('rate') ?? 0) }}%</dd></div>
        <div><dt>{{ t('Проценты') }}</dt><dd>{{ locale.formatNumber(previewNumber('interest') ?? 0) }}</dd></div>
        <div><dt>{{ t('Итого') }}</dt><dd>{{ locale.formatNumber(previewNumber('total') ?? 0) }}</dd></div>
      </dl>
    </article>
  </div>
</template>

<style scoped>
.bank-panel {
  --inset: clamp(1rem, 3vw, 1.5rem);
  --muted: color-mix(in srgb, var(--nf-color-text-muted) 78%, var(--nf-color-text));
  --danger: color-mix(in srgb, var(--nf-color-danger) 66%, var(--nf-color-text));
  container: bank / inline-size;
  min-width: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}

h2, h3, p, dl, dd, fieldset, legend { margin: 0; }
h3 { font-size: 1.1rem; line-height: 1.3; }
dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--nf-space-3); }
dt, label, legend { color: var(--muted); font-size: .86rem; font-weight: 600; line-height: 1.35; }
dd { margin-top: .2rem; font-size: 1.06rem; font-weight: 750; line-height: 1.2; }
ion-icon { flex: none; font-size: 1.15rem; }
.nf-button { min-width: 0; max-width: 100%; line-height: 1.25; white-space: normal; text-wrap: balance; }
.nf-button:focus-visible, input:focus-visible { outline: 3px solid var(--nf-color-focus); outline-offset: 2px; }

/* Shared overview and bank event action. */
.bank-hero {
  isolation: isolate;
  position: relative;
  display: grid;
  grid-template-areas: 'safe heading action' 'safe summary summary';
  grid-template-columns: clamp(8rem, 15cqi, 10.5rem) minmax(0, 1fr) fit-content(45%);
  align-items: center;
  column-gap: var(--inset);
  overflow: hidden;
  padding: var(--inset);
  border-radius: calc(var(--nf-radius-lg) - 1px) calc(var(--nf-radius-lg) - 1px) 0 0;
  color: white;
  background:
    radial-gradient(circle at 9% 50%, #5e59bd 0%, transparent 20%),
    radial-gradient(ellipse at 108% 120%, #168983 0%, transparent 55%),
    linear-gradient(120deg, #293379 0%, #403a90 44%, #154876 100%);
}
.bank-hero::before, .bank-hero::after {
  content: '';
  position: absolute;
  z-index: -1;
  width: 23rem;
  aspect-ratio: 1;
  top: -17rem;
  right: 12%;
  border-radius: 50%;
  border: 1px solid rgb(255 255 255 / 10%);
  box-shadow: 0 0 0 1.25rem rgb(255 255 255 / 3%), 0 0 0 3rem rgb(255 255 255 / 2.5%);
  pointer-events: none;
}
.bank-hero::after { top: auto; right: -14rem; bottom: -16rem; }
.bank-safe {
  grid-area: safe;
  width: 100%;
  height: auto;
  filter: drop-shadow(0 .45rem .65rem rgb(12 14 66 / 35%));
}
.bank-heading { grid-area: heading; }
.bank-heading p { color: #d7ddff; font-size: .75rem; line-height: 1.4; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
.bank-heading h2 { margin-top: .125rem; font: 800 1.75rem/1.1 var(--nf-font-serif); }
.process-button {
  grid-area: action;
  padding-inline: .85rem;
  color: white;
  background: rgb(255 255 255 / 11%);
  border-color: rgb(255 255 255 / 36%);
  font-size: .9rem;
}
.process-button:hover:not(:disabled) { background: rgb(255 255 255 / 21%); }
.process-button:focus-visible { outline-color: white; }
.bank-summary {
  grid-area: summary;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid rgb(255 255 255 / 22%);
  column-gap: 0;
}
.bank-summary > div { display: grid; align-content: space-between; padding-inline: var(--inset); }
.bank-summary > div + div { border-left: 1px solid rgb(255 255 255 / 22%); }
.bank-summary > div:first-child { padding-left: 0; }
.bank-summary > div:last-child { padding-right: 0; }
.bank-summary dt { display: flex; gap: .4rem; align-items: center; color: #f0f3ff; font-weight: 500; }
.bank-summary ion-icon { color: #ffe192; }
.bank-summary > div:nth-child(2) ion-icon { color: #ace6ff; }
.bank-summary > div:nth-child(3) ion-icon { color: #e4caff; }
.bank-summary > div:last-child ion-icon { color: #97ffe2; }
.bank-summary dd { font-size: 1.55rem; margin-top: .4rem; }

/* The same colours identify an offer and its active contract. */
.deposit { --accent: #087762; --tint: #1cc99b; }
.credit { --accent: #5944b6; --tint: #9a81fa; }
.bank-products {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 25rem), 1fr));
  padding: var(--inset);
  gap: var(--nf-space-4);
}
.product-card, .bank-form {
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--nf-space-4);
  align-content: start;
}
.product-card, .bank-form:not(:only-child) { border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); padding: 1rem; }
.product-card {
  background: linear-gradient(165deg, color-mix(in srgb, var(--tint) 13%, var(--nf-color-surface-raised)) 0, var(--nf-color-surface-raised) 70%);
  border-color: color-mix(in srgb, var(--tint) 40%, var(--nf-color-border));
}
.product-card header { display: flex; align-items: center; gap: .65rem; }
.product-card header .game-art { --game-art-size: 2.4rem; }
.product-card header span {
  margin-left: auto;
  padding: .3rem .65rem;
  border-radius: var(--nf-radius-pill);
  color: color-mix(in srgb, var(--tint) 30%, var(--nf-color-text));
  background: color-mix(in srgb, var(--tint) 18%, var(--nf-color-surface));
  font-size: .83rem;
  font-weight: 700;
}
.product-card dl { padding-bottom: 1rem; border-bottom: 1px solid color-mix(in srgb, var(--nf-color-border) 68%, transparent); }
.product-card dl > div:first-child dd, .preview-card dl > div:last-child dd { font-size: 1.24rem; color: color-mix(in srgb, var(--tint, var(--nf-color-primary)) 30%, var(--nf-color-text)); }
.overdue dd { color: var(--danger); }
.amount-action, .button-row, .bank-form-footer { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); align-items: stretch; }
.amount-action { align-items: flex-end; }
.amount-action label { flex: 1 1 10rem; }
.amount-action button, .product-card .button-row button { flex: 1 1 8rem; }
.product-card .nf-button { padding-inline: .7rem; font-size: .9rem; }
.primary-action { background: var(--accent); color: white; }
.primary-action:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 84%, black); }
.danger-button { border-color: color-mix(in srgb, var(--danger) 44%, transparent); background: transparent; color: var(--danger); }
.danger-button:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 9%, transparent); }

.bank-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--nf-space-3); align-items: end; }
fieldset { min-width: 0; padding: 0; border: 0; grid-column: 1 / -1; }
legend { padding: 0; margin-bottom: .4rem; }
label { display: grid; gap: .4rem; min-width: 0; }
input { accent-color: var(--accent); }
.product-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
.product-options label {
  display: flex;
  gap: .45rem;
  justify-content: center;
  align-items: center;
  min-height: 3rem;
  padding: .45rem .6rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  color: var(--nf-color-text);
  background: var(--nf-color-surface-raised);
  cursor: pointer;
  font-size: .95rem;
  font-weight: 700;
}
.product-options .game-art { --game-art-size: 1.8rem; }
.product-options label.selected:not(.unavailable), .product-options label:hover:not(.unavailable) {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--tint));
  background: color-mix(in srgb, var(--tint) 14%, var(--nf-color-surface));
}
.product-options label.unavailable { color: var(--muted); background: var(--nf-color-surface-muted); cursor: not-allowed; }
.product-options .unavailable .game-art { display: none; }
.product-options input, .checkbox-label input { width: 1.05rem; height: 1.05rem; flex: none; margin: 0; cursor: inherit; }
.bank-input { position: relative; display: flex; align-items: center; min-width: 0; }
.bank-input .game-art, .bank-input ion-icon { position: absolute; left: .75rem; pointer-events: none; }
.bank-input ion-icon { left: .9rem; color: var(--muted); }
.bank-input input {
  width: 100%;
  min-width: 0;
  min-height: 3rem;
  padding: .55rem .6rem .55rem 2.65rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  color: var(--nf-color-text);
  background: var(--nf-color-surface-raised);
  font-size: 1rem;
  font-weight: 650;
}
.checkbox-label { display: flex; align-items: center; min-height: 2.5rem; gap: .55rem; color: var(--nf-color-text); cursor: pointer; }
.bank-form-actions { margin-left: auto; }
.preview-card {
  margin: 0 var(--inset) var(--inset);
  padding: 1rem;
  border-radius: var(--nf-radius-md);
  background: color-mix(in srgb, var(--nf-color-primary) 8%, var(--nf-color-surface));
}
.preview-card h3 { margin-bottom: .75rem; font-size: 1rem; }
.preview-card dl { grid-template-columns: repeat(4, minmax(0, 1fr)); }

@container bank (min-width: 52rem) {
  .bank-form:only-child .bank-fields { grid-template-columns: 1.65fr repeat(2, minmax(0, 1fr)); }
  .bank-form:only-child fieldset { grid-column: auto; }
}
@container bank (max-width: 60rem) {
  .bank-hero {
    grid-template-areas: 'safe heading action' 'summary summary summary';
    grid-template-columns: 6rem minmax(0, 1fr) fit-content(45%);
    column-gap: 1rem;
  }
}
@container bank (max-width: 46rem) {
  .bank-summary, .preview-card dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .bank-summary > div:nth-child(odd) { border-left: 0; padding-left: 0; }
  .bank-summary > div:nth-child(even) { padding-right: 0; }
  .bank-summary dd { font-size: 1.3rem; }
}
@container bank (max-width: 36rem) {
  .bank-hero {
    grid-template-areas: 'safe heading' 'action action' 'summary summary';
    grid-template-columns: clamp(5rem, 23cqi, 6rem) minmax(0, 1fr);
  }
  .process-button { margin-top: .75rem; }
}
@container bank (max-width: 30rem) {
  .bank-heading h2 { font-size: 1.4rem; }
  .bank-summary dt { font-size: .8rem; }
  .bank-form-actions { width: 100%; }
  .bank-form-actions button { flex: 1 1 8rem; padding-inline: .5rem; font-size: .9rem; }
  .product-card, .bank-form:not(:only-child) { padding: .8rem; }
  .product-options label { gap: .35rem; padding-inline: .35rem; font-size: .9rem; }
  .product-options .game-art { --game-art-size: 1.5rem; }
}
@container bank (max-width: 22rem) {
  .product-options .game-art, .bank-input .game-art, .bank-input ion-icon { display: none; }
  .bank-input input { padding-left: .55rem; }
  .bank-summary > div { padding-inline: .65rem; }
  .bank-summary dt { display: grid; align-content: start; }
  .amount-action > * { flex-basis: 100%; }
}
</style>
