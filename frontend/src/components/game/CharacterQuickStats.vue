<script setup lang="ts">
import { computed, inject, ref } from 'vue'

import AnimatedNumber from '@/components/ui/AnimatedNumber.vue'
import { useLocaleStore } from '@/stores/locale'
import type { BankState, GameProfile } from '@/types/game'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import { gameTabs, openGameTab, type GameTab } from './gameTab'

const props = defineProps<{
  profile: Pick<GameProfile, 'level' | 'coins' | 'health' | 'max_health' | 'inspiration' | 'max_inspiration'>
    & Partial<Pick<GameProfile, 'writing_session_streak' | 'session_streak_shields' | 'session_grade_boosts'
      | 'experience' | 'next_level_experience'>>
  bank?: BankState
  expanded?: boolean
  cloud?: boolean
}>()

const locale = useLocaleStore()
const t = locale.translate
const navigate = inject(openGameTab, null)
const selected = ref<string | null>(null)

interface Stat {
  icon: string
  title: string
  hint: string
  value: number
  max?: number
  meter?: { value: number; max: number; label: string }
  destination: GameTab
}

const stats = computed(() => {
  const p = props.profile
  const rows: Stat[] = [
    {
      icon: 'level', title: 'Уровень', value: p.level, destination: 'growth',
      hint: 'За работу над текстом вы получаете опыт и повышаете уровень.',
      meter: p.next_level_experience === undefined ? undefined : {
        value: p.next_level_experience === null ? 1 : p.next_level_experience > 0 ? p.experience ?? 0 : 0,
        max: Math.max(1, p.next_level_experience ?? 1), label: 'Опыт до следующего уровня',
      },
    },
    {
      icon: 'coins', title: 'Монеты', value: p.coins, destination: 'shop',
      hint: 'Монеты можно потратить в магазине и на личные награды.',
    },
    {
      icon: 'health', title: 'Здоровье', value: p.health, max: p.max_health, destination: 'shop',
      hint: 'Чтобы восстановить здоровье, используйте зелье здоровья.',
      meter: { value: p.health, max: p.max_health || 1, label: 'Запас здоровья' },
    },
    {
      icon: 'inspiration', title: 'Вдохновение', value: p.inspiration, max: p.max_inspiration,
      destination: 'shop', hint: 'Вдохновение можно расходовать на творческие способности.',
      meter: { value: p.inspiration, max: p.max_inspiration || 1, label: 'Запас вдохновения' },
    },
  ]
  if (p.writing_session_streak !== undefined) rows.push({
    icon: 'streak', title: 'Стрик сессий', value: p.writing_session_streak, destination: 'inventory',
    hint: 'Щит защищает серию при неудаче, а медаль повышает оценку успешной сессии.',
  })
  return rows
})

const current = computed(() => stats.value.find((item) => item.icon === selected.value))
const destination = computed(() => gameTabs.find((item) => item.key === current.value?.destination))

function amount(stat: Stat): string {
  return locale.formatNumber(stat.value) + (stat.max === undefined ? '' : ' / ' + locale.formatNumber(stat.max))
}

function goTo(tab: GameTab): void {
  selected.value = null
  navigate?.(tab)
}
</script>

<template>
  <aside :class="expanded ? 'resource-grid' : 'character-quick-stats'" :aria-label="t('Параметры персонажа')">
    <button
      v-for="stat in stats"
      :key="stat.icon"
      type="button"
      :class="expanded ? ['game-tile', 'resource-card', stat.icon + '-card'] : ['quick-stat', 'quick-stat--' + stat.icon]"
      :title="expanded ? undefined : t(stat.title)"
      :aria-label="expanded ? undefined : t(stat.title) + ': ' + amount(stat)"
      aria-haspopup="dialog"
      @click="selected = stat.icon"
    >
      <GameArt :icon="stat.icon" compact />
      <template v-if="expanded">
        <span class="game-tile-name">{{ t(stat.title) }}</span>
        <strong :data-testid="cloud && (stat.icon === 'level' || stat.icon === 'coins') ? 'cloud-game-' + stat.icon : undefined">
          <AnimatedNumber :value="stat.value" :digits="1" />
          <small v-if="stat.max !== undefined"> / {{ locale.formatNumber(stat.max) }}</small>
        </strong>
        <template v-if="stat.icon === 'level'">
          <small v-if="profile.next_level_experience === null">{{ t('Максимальный уровень') }}</small>
          <small v-else-if="profile.experience !== undefined && profile.next_level_experience !== undefined">
            <span :data-testid="cloud ? 'cloud-game-experience' : undefined">{{ locale.formatNumber(profile.experience, 0) }}</span>
            / {{ locale.formatNumber(profile.next_level_experience, 0) }} {{ t('опыта') }}
          </small>
        </template>
        <template v-if="stat.icon === 'coins'">
          <small v-if="bank?.credit">{{ t('Кредит') }}: {{ locale.formatNumber(bank.credit.remaining) }}</small>
          <small v-if="bank?.deposit">{{ t('Вклад') }}: {{ locale.formatNumber(bank.deposit.total) }}</small>
        </template>
        <small v-if="stat.icon === 'streak'">
          {{ t('Щиты') }}: {{ profile.session_streak_shields }} · {{ t('Медали качества') }}: {{ profile.session_grade_boosts }}
        </small>
        <progress v-if="stat.meter" :value="stat.meter.value" :max="stat.meter.max" :aria-label="t(stat.meter.label)" />
      </template>
      <span v-else :data-testid="cloud && stat.icon === 'coins' ? 'cloud-game-coins' : undefined">{{ amount(stat) }}</span>
    </button>
  </aside>

  <GameDetailDialog v-if="current" :title="t(current.title)" :icon="current.icon" @close="selected = null">
    <div class="stat-details" :class="current.icon + '-card'">
      <strong>{{ amount(current) }}</strong>
      <template v-if="current.icon === 'level'">
        <span v-if="profile.next_level_experience === null">{{ t('Максимальный уровень') }}</span>
        <span v-else-if="profile.experience !== undefined && profile.next_level_experience !== undefined">
          {{ locale.formatNumber(profile.experience, 0) }} / {{ locale.formatNumber(profile.next_level_experience, 0) }} {{ t('опыта') }}
        </span>
      </template>
      <template v-if="current.icon === 'streak'">
        <span v-if="profile.session_streak_shields !== undefined" class="stat-icon">
          <GameArt icon="shield" compact />{{ t('Щиты') }} · {{ profile.session_streak_shields }}
        </span>
        <span v-if="profile.session_grade_boosts !== undefined" class="stat-icon">
          <GameArt icon="medal" compact />{{ t('Медали качества') }} · {{ profile.session_grade_boosts }}
        </span>
      </template>
      <progress v-if="current.meter" :value="current.meter.value" :max="current.meter.max" :aria-label="t(current.meter.label)" />
      <p>{{ t(current.hint) }}</p>
      <button v-if="navigate && destination" class="nf-button" type="button" @click="goTo(destination.key)">
        {{ t(destination.label) }}
      </button>
    </div>
  </GameDetailDialog>
</template>

<style scoped src="./resource-cards.css"></style>
<style scoped>
.character-quick-stats {
  position: sticky;
  z-index: 4;
  top: calc(env(safe-area-inset-top) + 4rem);
  display: flex;
  width: fit-content;
  max-width: 100%;
  margin: 0 auto var(--nf-space-3);
  overflow-x: auto;
  scrollbar-width: thin;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-pill);
  background: var(--nf-color-surface-raised);
  box-shadow: var(--nf-shadow-card);
}
.quick-stat, .stat-icon {
  display: inline-flex;
  align-items: center;
  gap: var(--nf-space-2);
}
.quick-stat {
  flex: none;
  padding: .5rem .85rem;
  border: none;
  border-right: 1px solid var(--nf-color-border);
  background: transparent;
  color: var(--nf-color-text);
  font: inherit;
  font-size: .85rem;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  cursor: pointer;
}
.quick-stat:last-child { border-right: none; }
.quick-stat:hover { background: var(--nf-color-primary-soft); }
.quick-stat:focus-visible { outline: 3px solid var(--nf-color-focus); outline-offset: -3px; }

.stat-details {
  display: grid;
  gap: var(--nf-space-3);
  line-height: 1.45;
}
.stat-details strong { font-size: 1.5rem; }
.stat-details p { margin: 0; }

@media (max-width: 44rem) {
  .quick-stat { gap: .3rem; padding-inline: .5rem; }
}
@media (max-width: 28rem) {
  .quick-stat { flex-direction: column; gap: .12rem; padding: .3rem .45rem; }
}
</style>
