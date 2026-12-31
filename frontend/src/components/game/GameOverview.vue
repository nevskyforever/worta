<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import type { BankState, GameBuff, GameBuffs, GameProfile, SpecializationsState, StreakFreezesState } from '@/types/game'
import CharacterQuickStats from './CharacterQuickStats.vue'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import { gameLabel, itemIcon, specializationIcon } from './gameArt'
import { openGameTab } from './gameTab'

const props = defineProps<{
  profile: Pick<GameProfile, 'level' | 'experience' | 'next_level_experience' | 'coins' | 'health' |
    'max_health' | 'inspiration' | 'max_inspiration'> & Partial<Pick<GameProfile,
    'writing_session_streak' | 'session_streak_shields' | 'session_grade_boosts'>> & {
      pending_bonuses: Partial<GameProfile['pending_bonuses']>
    }
  cloud?: boolean
  bank?: BankState
  buffs?: GameBuffs
  specializations?: SpecializationsState
  streakFreezes: Omit<StreakFreezesState, 'date'>
  busy: boolean
}>()

const emit = defineEmits<{
  applyFreeze: [target: 'global' | 'project', projectId?: string]
  effectsExpired: []
}>()

const locale = useLocaleStore()
const t = locale.translate
const navigate = inject(openGameTab, null)
const specialization = computed(() => props.specializations?.items.find((item) => item.selected))
const showSpecialization = ref(false)
const showTotals = ref(false)
const selectedBuff = shallowRef<GameBuff | null>(null)
const selectedBonusKey = ref<string | null>(null)
const freezeTarget = ref('global')
const clock = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined
let expiredSignature = ''
const serverOffset = ref(0)
const effectsReceivedAt = ref(clock.value)

function remainingSeconds(buff: GameBuffs['positive'][number]): number | null {
  if (!buff.expires_at) return null
  if (typeof buff.remaining_seconds === 'number') {
    return Math.ceil(buff.remaining_seconds - Math.max(0, clock.value - effectsReceivedAt.value) / 1_000)
  }
  const endsAt = Date.parse(buff.expires_at)
  return Number.isNaN(endsAt) ? null : Math.ceil((endsAt - (clock.value + serverOffset.value)) / 1_000)
}

const activeBuffs = computed(() => ({
  positive: (props.buffs?.positive ?? []).filter((buff) => (remainingSeconds(buff) ?? 1) > 0),
  negative: (props.buffs?.negative ?? []).filter((buff) => (remainingSeconds(buff) ?? 1) > 0),
}))
const groups = [
  { kind: 'positive', title: 'Активные усиления', empty: 'Сейчас активных усилений нет.' },
  { kind: 'negative', title: 'Активные ограничения', empty: 'Сейчас активных ограничений нет.' },
] as const

watch(activeBuffs, ({ positive, negative }) => {
  const buff = selectedBuff.value
  if (buff && !positive.includes(buff) && !negative.includes(buff)) selectedBuff.value = null
})

const selectedFreezeProject = computed(() =>
  props.streakFreezes.projects.find((project) => project.project_id === freezeTarget.value),
)

interface BuffSummary {
  target: string
  value: number
  kind: 'positive' | 'negative'
}

const buffSummaries = computed<BuffSummary[]>(() => {
  const totals = new Map<string, { positive: number; negative: number }>()
  for (const [kind, items] of [
    ['positive', activeBuffs.value.positive],
    ['negative', activeBuffs.value.negative],
  ] as const) {
    for (const buff of items) {
      const target = buff.target || 'параметр'
      const current = totals.get(target) ?? { positive: 0, negative: 0 }
      const amount = Math.abs(buff.value) * Math.max(1, buff.stacks)
      current[kind] += amount
      totals.set(target, current)
    }
  }
  return [...totals.entries()].flatMap(([target, values]) => [
    ...(values.positive > 0 ? [{ target, value: values.positive, kind: 'positive' as const }] : []),
    ...(values.negative > 0 ? [{ target, value: values.negative, kind: 'negative' as const }] : []),
  ])
})

const bonusSources: Record<string, [string, string, string?]> = {
  writing: ['Запись текста', 'inspiration', 'Бонус к следующей записи: +{0}%.'],
  session: ['Писательская сессия', 'ink', 'Бонус следующей успешной сессии: +{0}%'],
  challenge: ['Испытание', 'lightning'],
  manuscript: ['Рубеж рукописи', 'compass', 'Бонус следующих рубежей рукописи: +{0}%'],
}
const pendingBonuses = computed(() => {
  const bonuses = Object.entries(props.profile.pending_bonuses)
    .filter(([, value]) => value > 0)
    .map(([key, value]) => {
      const [title, icon, description] = bonusSources[key] ?? [key, 'unknown']
      const percent = locale.formatNumber(value * 100)
      const text = '+' + percent + '%'
      return {
        key, title: t(title), icon, text,
        detail: description ? t(description, { 0: percent })
          : key === 'challenge' && value === 0.25 ? t('+25% к следующему испытанию.') : text,
      }
    })
  for (const spec of props.specializations?.items ?? []) {
    if (spec.ability.pending) bonuses.push({
      key: 'spec-' + spec.key, title: gameLabel(t(spec.ability.name)),
      icon: specializationIcon(spec.name), text: gameLabel(t(spec.name)), detail: t(spec.ability.description),
    })
  }
  return bonuses
})
const selectedBonus = computed(() => pendingBonuses.value.find((row) => row.key === selectedBonusKey.value))
watch(selectedBonus, (row) => { if (!row) selectedBonusKey.value = null })

function buffIcon(buff: GameBuff): string {
  const icon = itemIcon(gameLabel(buff.source || buff.name))
  if (icon !== 'unknown') return icon
  if (buff.name.includes('Супер бустер опыта')) return itemIcon('Часовое зелье просвещения')
  if (buff.name.includes('Супербустер прибыли')) return itemIcon('Часовое зелье супердоходности')
  if (buff.target === 'health_recovery') return 'health'
  if (buff.target === 'coins') return 'coins'
  if (buff.target === 'inspiration') return 'inspiration'
  return 'lightning'
}

function modifier(buff: GameBuff): string {
  const negative = activeBuffs.value.negative.includes(buff)
  const amount = Math.abs(buff.value) * Math.max(1, buff.stacks)
  return (negative ? '−' : '+') + locale.formatNumber(amount, 3) + ' · ' + targetName(buff.target || 'параметр')
}

function targetName(key: string): string {
  const names: Record<string, string> = {
    coins: 'Монеты',
    exp: 'Опыт',
    health_recovery: 'Восстановление здоровья',
    inspiration: 'Вдохновение',
  }
  return t(names[key] ?? key)
}

function remainingLabel(buff: GameBuffs['positive'][number]): string | null {
  const seconds = remainingSeconds(buff)
  if (seconds === null || seconds <= 0) return null
  const hours = Math.floor(seconds / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  const rest = seconds % 60
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

onMounted(() => { clockTimer = setInterval(() => { clock.value = Date.now() }, 1_000) })
onBeforeUnmount(() => clearInterval(clockTimer))
watch(() => props.buffs, (buffs) => {
  if (!buffs) return
  effectsReceivedAt.value = Date.now()
  const parsed = Date.parse(buffs.server_time)
  serverOffset.value = Number.isNaN(parsed) ? 0 : parsed - effectsReceivedAt.value
  expiredSignature = ''
}, { immediate: true })
watch(clock, () => {
  if (!props.buffs) return
  const expired = [...props.buffs.positive, ...props.buffs.negative]
    .filter((buff) => (remainingSeconds(buff) ?? 1) <= 0)
    .map((buff) => `${buff.name}:${buff.started_at}`)
    .sort()
    .join('|')
  if (!expired || expired === expiredSignature) return
  expiredSignature = expired
  emit('effectsExpired')
})
</script>

<template>
  <section class="overview" :aria-label="t('Состояние героя')">
    <header class="overview-heading">
      <h2>{{ t('Параметры персонажа') }}</h2>
      <button
        v-if="specialization"
        type="button"
        class="detail-link"
        aria-haspopup="dialog"
        @click="showSpecialization = true"
      >
        <GameArt :icon="specializationIcon(specialization.name)" compact />
        {{ gameLabel(t(specialization.name)) }} · {{ t('Ранг') }} {{ specialization.mastery_rank }}
      </button>
    </header>

    <CharacterQuickStats expanded :profile="profile" :bank="bank" :cloud="cloud" />

    <header v-if="buffs || pendingBonuses.length" class="overview-heading">
      <h2>{{ t('Эффекты') }}</h2>
      <button
        v-if="buffSummaries.length"
        type="button"
        class="detail-link"
        aria-haspopup="dialog"
        @click="showTotals = true"
      >
        {{ t('Подробные коэффициенты') }}
        <span aria-hidden="true">›</span>
      </button>
    </header>

    <section v-if="buffSummaries.length" class="buff-summary-grid" :aria-label="t('Сводка эффектов')">
      <div
        v-for="summary in buffSummaries"
        :key="summary.kind + summary.target"
        class="buff-summary-card"
        :class="'buff-summary-card--' + summary.kind"
      >
        <strong>{{ summary.kind === 'positive' ? '+' : '−' }}{{ locale.formatNumber(summary.value, 3) }}</strong>
        <span>{{ targetName(summary.target) }}</span>
      </div>
    </section>

    <section v-if="pendingBonuses.length" class="buff-panel buff-panel--pending" :aria-label="t('Ожидающие усиления')">
      <h3>{{ t('Ожидающие усиления') }} <span>{{ locale.formatNumber(pendingBonuses.length) }}</span></h3>
      <ul class="tag-list">
        <li v-for="row in pendingBonuses" :key="row.key">
          <button type="button" class="game-tile effect-card" aria-haspopup="dialog" @click="selectedBonusKey = row.key">
            <GameArt :icon="row.icon" compact />
            <span class="effect-copy">
              <strong>{{ row.title }}</strong>
              <span class="effect-value">{{ row.text }}</span>
            </span>
          </button>
        </li>
      </ul>
    </section>

    <div v-if="buffs" class="buff-columns">
      <div v-if="!activeBuffs.positive.length && !activeBuffs.negative.length" class="empty-effects">
        <p v-for="group in groups" :key="group.kind" class="empty-copy">{{ t(group.empty) }}</p>
      </div>
      <template v-for="group in groups" :key="group.kind">
        <section
          v-if="activeBuffs[group.kind].length"
          class="buff-panel"
          :class="'buff-panel--' + group.kind"
          :aria-label="t(group.title)"
        >
          <h3>{{ t(group.title) }} <span>{{ locale.formatNumber(activeBuffs[group.kind].length) }}</span></h3>
          <ul class="buff-list">
            <li v-for="(buff, index) in activeBuffs[group.kind]" :key="buff.name + ':' + buff.started_at + ':' + index">
              <button
                type="button"
                class="game-tile effect-card"
                :data-effect-icon="buffIcon(buff)"
                aria-haspopup="dialog"
                @click="selectedBuff = buff"
              >
                <GameArt :icon="buffIcon(buff)" compact />
                <span class="effect-copy">
                  <strong>
                    {{ gameLabel(t(buff.name)) }}
                    <span v-if="buff.stacks > 1" class="effect-stacks">×{{ buff.stacks }}</span>
                  </strong>
                  <span class="effect-meta">
                    <span class="effect-value">{{ modifier(buff) }}</span>
                    <span v-if="remainingLabel(buff)" class="effect-countdown">
                      <span class="visually-hidden">{{ t('Осталось') }}</span>
                      <time class="buff-timer">{{ remainingLabel(buff) }}</time>
                    </span>
                    <span v-else class="effect-duration">{{ t('Бессрочно') }}</span>
                  </span>
                </span>
              </button>
            </li>
          </ul>
        </section>
      </template>
    </div>

    <section class="freeze-panel" aria-labelledby="streak-freeze-title">
      <GameArt icon="freeze" class="effect-art" />
      <div>
        <h2 id="streak-freeze-title">{{ t('Заморозка стрика') }}</h2>
        <p>
          {{ t('Сохраните серию на сегодня, если не получится написать текст.') }}
          {{ t('В инвентаре') }}: <strong>{{ streakFreezes.inventory_count }}</strong>
        </p>
      </div>
      <label>
        <span>{{ t('Стрик') }}</span>
        <select v-model="freezeTarget" class="freeze-target-select">
          <option value="global">{{ t('Общий стрик') }}</option>
          <option
            v-for="project in streakFreezes.projects"
            :key="project.project_id"
            :value="project.project_id"
          >
            {{ project.name }} · {{ project.source_count }}
          </option>
        </select>
      </label>
      <button
        class="nf-button"
        type="button"
        :disabled="
          busy ||
          (freezeTarget === 'global'
            ? !streakFreezes.global_available
            : (selectedFreezeProject?.source_count ?? 0) < 1)
        "
        @click="
          freezeTarget === 'global'
            ? emit('applyFreeze', 'global')
            : emit('applyFreeze', 'project', freezeTarget)
        "
      >
        {{ t('Применить заморозку') }}
      </button>
    </section>

    <GameDetailDialog
      v-if="selectedBuff"
      :title="gameLabel(t(selectedBuff.name))"
      :icon="buffIcon(selectedBuff)"
      @close="selectedBuff = null"
    >
      <div class="detail-content">
        <strong>{{ modifier(selectedBuff) }}<span v-if="selectedBuff.stacks > 1"> · ×{{ selectedBuff.stacks }}</span></strong>
        <p v-if="selectedBuff.description">{{ gameLabel(t(selectedBuff.description)) }}</p>
        <p v-if="selectedBuff.source">{{ t('Источник') }} · {{ gameLabel(t(selectedBuff.source)) }}</p>
        <p v-if="remainingLabel(selectedBuff)">
          {{ t('Осталось') }} <time class="buff-timer">{{ remainingLabel(selectedBuff) }}</time>
        </p>
        <p v-else>{{ t('Бессрочно') }}</p>
      </div>
    </GameDetailDialog>

    <GameDetailDialog
      v-if="selectedBonus"
      :title="selectedBonus.title"
      :icon="selectedBonus.icon"
      @close="selectedBonusKey = null"
    >
      <div class="detail-content">
        <strong>{{ selectedBonus.detail }}</strong>
        <p>{{ t('Ожидает применения') }}</p>
      </div>
    </GameDetailDialog>

    <GameDetailDialog
      v-if="showTotals && buffs"
      :title="t('Подробные коэффициенты')"
      icon="lightning"
      @close="showTotals = false"
    >
      <section v-for="group in groups" :key="group.kind" class="detail-content">
        <h3>{{ t(group.title) }}</h3>
        <p v-if="!activeBuffs[group.kind].length" class="empty-copy">{{ t(group.empty) }}</p>
        <p v-for="(buff, i) in activeBuffs[group.kind]" :key="i" class="detail-line">
          <GameArt :icon="buffIcon(buff)" compact />
          <span>{{ gameLabel(t(buff.name)) }}<template v-if="buff.stacks > 1"> ×{{ buff.stacks }}</template></span>
          <strong>{{ modifier(buff) }}</strong>
        </p>
      </section>
    </GameDetailDialog>

    <GameDetailDialog
      v-if="showSpecialization && specialization"
      :title="gameLabel(t(specialization.name))"
      :icon="specializationIcon(specialization.name)"
      @close="showSpecialization = false"
    >
      <div class="detail-content">
        <strong>{{ t('Ранг мастерства') }} · {{ specialization.mastery_rank }}</strong>
        <p>{{ t('Пассивный бонус') }} · +{{ locale.formatNumber(specialization.passive_bonus * 100) }}%</p>
        <strong>{{ gameLabel(t(specialization.ability.name)) }}</strong>
        <p>{{ t(specialization.ability.description) }}</p>
        <button v-if="navigate" type="button" class="nf-button" @click="navigate('growth')">{{ t('Развитие') }}</button>
      </div>
    </GameDetailDialog>
  </section>
</template>

<style scoped>
.overview {
  display: grid;
  gap: var(--nf-space-3);
  grid-template-columns: minmax(0, 1fr);
  container-type: inline-size;
}
.overview-heading, .detail-link, .buff-summary-grid, .buff-summary-card {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--nf-space-2);
}
.overview-heading {
  justify-content: space-between;
  margin-top: var(--nf-space-2);
}
h2, h3, p { margin: 0; }
h2 { font-size: 1.15rem; }
h3 { font-size: .95rem; }
.detail-link {
  padding: .35rem .5rem;
  border: none;
  border-radius: var(--nf-radius-sm);
  color: var(--nf-color-primary);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-weight: 650;
  font-size: .88rem;
}
.detail-link:hover { background: var(--nf-color-primary-soft); }
.detail-link:focus-visible { outline: 3px solid var(--nf-color-focus); }
.detail-link span { font-size: 1.2rem; }
.buff-summary-card--positive, .buff-panel--positive { --effect-accent: var(--nf-color-success); }
.buff-summary-card--negative, .buff-panel--negative { --effect-accent: var(--nf-color-danger); }
.buff-panel--pending { --effect-accent: var(--nf-color-primary); }
.buff-summary-card {
  gap: .15rem .45rem;
  padding: .3rem .6rem;
  border-radius: var(--nf-radius-sm);
  background: color-mix(in srgb, var(--effect-accent) 9%, var(--nf-color-surface));
  font-size: .84rem;
  overflow-wrap: anywhere;
}
.buff-summary-card strong, .effect-value {
  color: color-mix(in srgb, var(--effect-accent) 45%, var(--nf-color-text));
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.buff-columns, .buff-panel, .tag-list, .buff-list, .detail-content {
  display: grid;
  gap: var(--nf-space-2);
}
.buff-columns { gap: var(--nf-space-3); }
.buff-panel h3, .empty-effects {
  display: flex;
  align-items: center;
  gap: var(--nf-space-2);
}
.empty-effects { flex-wrap: wrap; gap: .25rem 1rem; }
.buff-panel h3 span, .effect-stacks {
  padding: .1rem .4rem;
  border-radius: var(--nf-radius-pill);
  background: color-mix(in srgb, var(--effect-accent) 12%, var(--nf-color-surface));
  font-size: .76rem;
  white-space: nowrap;
}
.tag-list, .buff-list {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  padding: 0;
  margin: 0;
  list-style: none;
}
.buff-list {
  max-height: 20rem;
  overflow-y: auto;
  padding: .25rem;
  margin: -.25rem;
}
.effect-card.game-tile {
  --game-art-size: 2.5rem;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  width: 100%;
  height: 100%;
  align-items: center;
  text-align: start;
  gap: .65rem;
  padding: .55rem .7rem;
  box-shadow: none;
}
.buff-panel--negative .effect-card {
  background: color-mix(in srgb, var(--effect-accent) 4%, var(--nf-color-surface));
}
.effect-copy {
  display: grid;
  gap: .2rem;
  font-size: .84rem;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.effect-copy strong { font-size: .92rem; }
.effect-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: .15rem .5rem;
}
.effect-duration, .effect-countdown {
  margin-inline-start: auto;
  font-size: .78rem;
}
.effect-duration, .empty-copy {
  color: var(--nf-color-text-muted);
}
.empty-copy { font-size: .85rem; }
.effect-countdown {
  padding: .1rem .4rem;
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-primary-soft);
  color: color-mix(in srgb, var(--nf-color-primary) 60%, var(--nf-color-text));
  font-weight: 700;
  white-space: nowrap;
}
.buff-timer { font-variant-numeric: tabular-nums; }
.detail-content { line-height: 1.45; overflow-wrap: anywhere; }
.detail-content + .detail-content { margin-top: var(--nf-space-4); }
.detail-line {
  display: grid;
  grid-template-columns: auto 1fr 1fr;
  align-items: center;
  gap: var(--nf-space-2);
  font-size: .9rem;
}
.detail-line strong { text-align: right; }

.effect-art {
  --game-art-size: 3.75rem;
  flex: 0 0 4.75rem;
  width: 4.75rem;
}
.freeze-panel {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(10rem, 13rem) auto;
  gap: var(--nf-space-3);
  align-items: center;
  padding: var(--nf-space-3);
  background: var(--nf-color-surface);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
}
.freeze-panel p, .freeze-panel label {
  color: var(--nf-color-text-muted);
  font-size: .85rem;
  line-height: 1.45;
}
.freeze-panel label { display: grid; min-width: 0; gap: var(--nf-space-1); }
.freeze-target-select {
  width: 100%;
  min-width: 0;
  height: 2.75rem;
  padding: .6rem .7rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-text);
  font: inherit;
  font-weight: 700;
}
.freeze-panel > .nf-button { align-self: end; min-height: 2.75rem; }
@container (max-width: 68rem) {
  .tag-list, .buff-list { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 55rem) {
  .freeze-panel { grid-template-columns: auto minmax(0, 1fr); }
  .freeze-panel label, .freeze-panel > .nf-button { grid-column: 1 / -1; }
}
@container (max-width: 42rem) {
  .tag-list, .buff-list { grid-template-columns: minmax(0, 1fr); }
  .effect-card.game-tile { --game-art-size: 2.25rem; gap: .5rem; padding: .5rem; }
  .effect-art { --game-art-size: 3rem; width: 4rem; flex-basis: 4rem; }
}
</style>
