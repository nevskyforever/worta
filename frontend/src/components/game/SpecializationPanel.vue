<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import type { Specialization, SpecializationsState } from '@/types/game'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import { specializationIcon } from './gameArt'

const props = defineProps<{
  specializations: SpecializationsState
  level: number
  busy: boolean
}>()

const emit = defineEmits<{
  select: [specializationId: string]
  activate: []
}>()

const locale = useLocaleStore()
const t = locale.translate
const selected = computed(() => props.specializations.items.find((item) => item.selected))
const openedKey = ref<string | null>(null)
const opened = computed(() => props.specializations.items.find(item => item.key === openedKey.value))

const elapsed = ref(0)
watch(() => props.specializations, (snapshot, _, cleanup) => {
  const received = snapshot.receivedAtMs ?? Date.now()
  const limit = Math.max(snapshot.change_seconds_remaining ?? 0, selected.value?.ability.remaining_seconds ?? 0)
  function tick() {
    elapsed.value = Math.max(0, Math.floor((Date.now() - received) / 1000))
  }
  tick()
  if (elapsed.value >= limit) return
  const timer = setInterval(() => {
    tick()
    if (elapsed.value >= limit) clearInterval(timer)
  }, 1000)
  cleanup(() => clearInterval(timer))
}, { immediate: true })
const changeDays = computed(() => {
  const seconds = props.specializations.change_seconds_remaining
  return seconds == null ? props.specializations.change_days_remaining
    : Math.max(0, Math.ceil((seconds - elapsed.value) / 86_400))
})
const abilitySeconds = computed(() => Math.max(0, (selected.value?.ability.remaining_seconds ?? 0) - elapsed.value))
const canSelect = computed(() => !props.busy
  && props.level >= props.specializations.unlocks_at_level
  && changeDays.value === 0)
const changeNotice = computed(() => {
  if (props.level < props.specializations.unlocks_at_level) {
    return t('Специализации откроются на уровне {level}.', { level: props.specializations.unlocks_at_level })
  }
  if (changeDays.value > 0) return t('Сменить специализацию можно через {days} дн.', { days: changeDays.value })
  return ''
})
const canActivate = computed(() => !props.busy && !!selected.value && !selected.value.ability.pending && !abilitySeconds.value)
const activationLabel = computed(() => {
  if (selected.value?.ability.pending) return t('Эффект ожидает применения')
  return abilitySeconds.value > 0 ? formatDuration(abilitySeconds.value) : t('Активировать')
})

function nextThreshold(item: Specialization) {
  return props.specializations.mastery_thresholds.find(value => value > item.mastery_experience)
}

function choose(item: Specialization) {
  if (!canSelect.value || item.selected) return
  openedKey.value = null
  emit('select', item.key)
}

function activate() {
  if (!canActivate.value) return
  openedKey.value = null
  emit('activate')
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return t('Готово')
  const totalMinutes = Math.ceil(seconds / 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0) return t('{hours} ч {minutes} мин', { hours, minutes })
  return t('{minutes} мин', { minutes })
}
</script>

<template>
  <p v-if="changeNotice" class="notice">{{ changeNotice }}</p>

  <div class="game-showcase">
    <div
      v-for="item in specializations.items"
      :key="item.key"
      class="game-tile"
      :class="{ 'selected-tile': item.selected }"
    >
      <button
        class="growth-preview"
        type="button"
        aria-haspopup="dialog"
        :aria-label="t(item.name)"
        @click="openedKey = item.key"
      >
        <GameArt :icon="specializationIcon(item.key)" />
        <span v-if="item.selected" class="game-tile-badge">{{ t('Выбрано') }}</span>
      </button>
      <article class="feature-card game-tile-copy growth-card" :class="{ 'feature-card--selected': item.selected }">
        <h3 class="game-tile-name">{{ t(item.name) }}</h3>
        <span class="game-tile-meta">{{ t(item.description) }}</span>
        <div class="growth-row">
          <strong>{{ t('Ранг') }} {{ locale.formatNumber(item.mastery_rank) }}</strong>
          <strong class="passive-bonus">+{{ locale.formatNumber(item.passive_bonus * 100) }}%</strong>
        </div>
        <progress
          v-if="item.selected && nextThreshold(item)"
          :value="item.mastery_experience"
          :max="nextThreshold(item)"
          :aria-label="t('Опыт мастерства')"
        />
        <button
          class="nf-button nf-button--secondary"
          type="button"
          :disabled="!canSelect || item.selected"
          @click="choose(item)"
        >
          {{ item.selected ? t('Выбрано') : t('Выбрать специализацию') }}
        </button>
      </article>
    </div>
  </div>

  <article v-if="selected" class="active-ability">
    <GameArt icon="lightning" compact />
    <div>
      <span>{{ t('Активная способность') }}</span>
      <h3>{{ t(selected.ability.name) }}</h3>
      <p>{{ t(selected.ability.description) }}</p>
    </div>
    <button class="nf-button" type="button" :disabled="!canActivate" @click="activate">{{ activationLabel }}</button>
  </article>

  <GameDetailDialog
    v-if="opened"
    :title="t(opened.name)"
    :icon="specializationIcon(opened.key)"
    @close="openedKey = null"
  >
    <div class="growth-details">
      <p>{{ t(opened.description) }}</p>
      <div class="growth-row">
        {{ t('Пассивный бонус') }} <strong>+{{ locale.formatNumber(opened.passive_bonus * 100) }}%</strong>
      </div>
      <div class="growth-row">
        {{ t('Ранг мастерства') }} <strong>{{ locale.formatNumber(opened.mastery_rank) }}</strong>
      </div>
      <div class="growth-row">
        {{ t('Опыт мастерства') }}
        <strong>
          {{ locale.formatNumber(opened.mastery_experience, 0) }}
          <template v-if="nextThreshold(opened)"> / {{ nextThreshold(opened) }}</template>
        </strong>
      </div>
      <progress
        v-if="nextThreshold(opened)"
        :value="opened.mastery_experience"
        :max="nextThreshold(opened)"
        :aria-label="t('Опыт мастерства')"
      />
      <div class="ability-info">
        <strong>{{ t(opened.ability.name) }}</strong>
        <p>{{ t(opened.ability.description) }}</p>
      </div>
      <template v-if="opened.selected">
        <p>{{ t('Повторная активация через {hours} ч после использования.', { hours: opened.ability.cooldown_hours }) }}</p>
        <button class="nf-button" type="button" :disabled="!canActivate" @click="activate">{{ activationLabel }}</button>
      </template>
      <template v-else>
        <p>{{ changeNotice || t('Сменить специализацию можно раз в {days} дн. Мастерство сохранится.', { days: specializations.change_cooldown_days }) }}</p>
        <button
          class="nf-button specialization-select"
          type="button"
          :disabled="!canSelect"
          @click="choose(opened)"
        >
          {{ t('Выбрать специализацию') }}
        </button>
      </template>
    </div>
  </GameDetailDialog>
</template>

<style scoped>
.notice,
.active-ability h3,
.active-ability p {
  margin: 0;
}

.notice,
.active-ability p {
  color: var(--nf-color-text-muted);
  line-height: 1.5;
}

.notice {
  margin-bottom: var(--nf-space-4);
}

.selected-tile {
  border-color: var(--nf-color-primary);
  background: var(--nf-color-primary-soft);
}

.feature-card .nf-button {
  padding-inline: var(--nf-space-2);
  font-size: 0.875rem;
}

.growth-row {
  font-size: 0.875rem;
}

.passive-bonus {
  color: var(--nf-color-primary);
}

progress {
  width: 100%;
  height: 0.45rem;
  accent-color: var(--nf-color-progress);
}

.ability-info {
  padding: var(--nf-space-3);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-muted);
}

.active-ability {
  --game-art-size: 2.75rem;
  display: flex;
  gap: var(--nf-space-4);
  align-items: center;
  justify-content: space-between;
  margin-top: var(--nf-space-4);
  padding: var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface-raised);
}

.active-ability > div {
  flex: 1;
}

.active-ability > div > span {
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.active-ability h3 {
  margin-top: var(--nf-space-1);
}

@media (max-width: 44rem) {
  .active-ability {
    align-items: stretch;
    flex-direction: column;
  }

  .active-ability .nf-button {
    width: 100%;
  }
}
</style>
