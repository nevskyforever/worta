<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import { chevronBackOutline, chevronForwardOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'
import type { GlobalStreakSummary } from '@/types/api'
import GameArt from '../game/GameArt.vue'
import GameDetailDialog from '../game/GameDetailDialog.vue'
import { streakIcon, streakStatusLabel } from './streakPresentation'

const props = defineProps<{ streak: GlobalStreakSummary }>()
const emit = defineEmits<{ close: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const days = computed(() => new Intl.NumberFormat(locale.localeTag, {
  style: 'unit', unit: 'day', unitDisplay: 'long',
}))
const maximum = computed(() => Math.max(1, props.streak.length, props.streak.max_length))
const period = 14
const page = ref(0)
const selectedDay = ref<string>()
watch([() => props.streak.history?.at(-1)?.day, () => props.streak.history?.length], () => {
  page.value = 0
  selectedDay.value = undefined
})
const end = computed(() => (props.streak.history?.length ?? 0) - page.value * period)
const history = computed(() => {
  const entries = props.streak.history ?? []
  const offset = Math.max(0, end.value - period)
  return entries.slice(offset, end.value).map(({ day, frozen }, index) => {
    const length = offset + index + 1
    const action = frozen ? t('Заморозка') : t('Цель выполнена')
    return { day, frozen, length, label: [locale.formatDate(day), days.value.format(length), action].join(' · ') }
  })
})
const selected = computed(() => history.value.find(item => item.day === selectedDay.value) ?? history.value.at(-1))
const forecast = computed(() => props.streak.forecast)
</script>

<template>
  <GameDetailDialog class="streak-dialog" :title="t('Глобальный стрик')" @close="emit('close')">
    <div class="streak-comparison">
      <div class="series">
        <GameArt :icon="streakIcon(streak.status)" compact />
        <div class="series-label">
          <span>{{ t('Текущий стрик') }}</span>
          <strong>{{ days.format(streak.length) }}</strong>
        </div>
        <div class="track"><div :style="{ width: (100 * streak.length / maximum) + '%' }" /></div>
        <small>{{ streakStatusLabel(streak.status, t) }}</small>
      </div>
      <div class="series best">
        <GameArt icon="streak-cup" compact />
        <div class="series-label">
          <span>{{ t('Лучший стрик') }}</span>
          <strong>{{ days.format(streak.max_length) }}</strong>
        </div>
        <div class="track"><div :style="{ width: (100 * streak.max_length / maximum) + '%' }" /></div>
      </div>
    </div>

    <figure v-if="selected" class="growth">
      <figcaption>
        {{ t('Рост стрика по дням') }}
        <span v-if="page || end > period" class="period">
          <button type="button" :disabled="end <= period" :aria-label="t('Предыдущие дни')" @click="page++">
            <IonIcon :icon="chevronBackOutline" aria-hidden="true" />
          </button>
          <button type="button" :disabled="!page" :aria-label="t('Следующие дни')" @click="page--">
            <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
          </button>
        </span>
      </figcaption>
      <div class="bars">
        <button v-for="entry in history" :key="entry.day" type="button" class="bar"
          :class="{ frozen: entry.frozen }"
          :aria-label="entry.label" :aria-pressed="selected.day === entry.day"
          @focus="selectedDay = entry.day" @mouseenter="selectedDay = entry.day" @click="selectedDay = entry.day">
          <span aria-hidden="true" :style="{ height: (100 * entry.length / end) + '%' }">
            <GameArt v-if="entry.frozen" icon="streak-frozen" compact />
          </span>
        </button>
      </div>
      <div class="range" aria-hidden="true">
        <span>{{ locale.formatDate(history[0]!.day) }}</span>
        <span v-if="history.length > 1">{{ locale.formatDate(history.at(-1)!.day) }}</span>
      </div>
      <p class="selection" aria-live="polite">{{ selected.label }}</p>
    </figure>

    <section v-if="forecast" class="forecast">
      <h3>{{ forecast.kind === 'start' ? t('Бонус за старт сегодня') : t('Бонус за продление сегодня') }}</h3>
      <div class="rewards">
        <span><GameArt icon="coins" compact />{{ t('Монеты') }} <strong>+{{ locale.formatNumber(forecast.coins) }}</strong></span>
        <span v-if="forecast.experience > 0"><GameArt icon="level" compact />{{ t('Опыт') }} <strong>+{{ locale.formatNumber(forecast.experience) }}</strong></span>
      </div>
      <p v-if="forecast.pending" class="hint">{{ t('Предварительный расчёт. Начисление зависит от синхронизации стрика.') }}</p>
    </section>
    <p v-if="forecast || streak.status === 'No' || streak.status === 'Active'" class="hint">
      {{ t('Выполните дневную цель хотя бы в одном проекте или этапе с включённым стриком.') }}
    </p>
  </GameDetailDialog>
</template>

<style scoped>
.streak-dialog.game-detail { width: 35rem; }
.streak-comparison { display: grid; gap: 1.15rem; margin-block: 1.3rem; }
.series {
  --bar-color: var(--nf-color-accent);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: .45rem .8rem;
}
.series .game-art { grid-row: 1 / 3; --game-art-size: 2.5rem; }
.series-label, .range { display: flex; justify-content: space-between; align-items: baseline; gap: .25rem .75rem; flex-wrap: wrap; }
.series-label { font-size: .9rem; font-weight: 600; }
.series-label strong { font-size: 1.1rem; }
.best { --bar-color: #e9a324; }
.series small { grid-column: 2; }
.series small::first-letter { text-transform: uppercase; }
.track { border-radius: 1rem; background: var(--nf-color-surface-muted); }
.track > div { height: .55rem; background: var(--bar-color); border-radius: inherit; }
.growth { margin: 0; padding-block: 1rem; border-top: 1px solid var(--nf-color-border); }
.growth figcaption, .forecast h3 { margin: 0; font-size: 1rem; font-weight: 650; }
.growth figcaption, .period { display: flex; align-items: center; justify-content: space-between; gap: .5rem; }
.period button {
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--nf-color-surface-muted);
  color: var(--nf-color-accent);
  cursor: pointer;
}
.period button:disabled { opacity: .4; cursor: default; }
.bars {
  display: flex;
  height: 7rem;
  margin: 1rem 0 .4rem;
  border-bottom: 1px solid var(--nf-color-border);
  background: repeating-linear-gradient(to top, transparent 0 calc(25% - 1px),
    color-mix(in srgb, var(--nf-color-border) 45%, transparent) calc(25% - 1px) 25%);
}
.bar {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: flex-end;
  justify-content: center;
  padding: 0 1px;
  cursor: pointer;
  background: transparent;
  border: 0;
}
.bar > span {
  position: relative;
  width: min(85%, 2.5rem);
  border-radius: .32rem .32rem 0 0;
  background: color-mix(in srgb, var(--nf-color-accent) 56%, var(--nf-color-surface));
}
.bar[aria-pressed="true"] > span { background: var(--nf-color-accent); }
.bar.frozen > span { background: repeating-linear-gradient(135deg, #41b9d1 0 5px, #86dfec 5px 9px); }
.bar.frozen[aria-pressed="true"] > span { box-shadow: inset 0 0 0 2px var(--nf-color-accent); }
.bar .game-art { position: absolute; top: -.5rem; left: 50%; transform: translateX(-50%); --game-art-size: 1.05rem; }
.range, small, .hint { color: var(--nf-color-text-muted); font-size: .83rem; }
.selection { margin: .6rem 0 0; font-size: .875rem; text-align: center; }
.forecast { padding: 1rem; background: var(--nf-color-primary-soft); border-radius: var(--nf-radius-md); }
.rewards, .rewards span { display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; align-items: center; }
.rewards { margin-top: .65rem; }
.rewards span { gap: .35rem; font-size: .9rem; }
.rewards strong { font-size: 1.05rem; }
.hint { margin: .85rem 0 0; line-height: 1.45; }
</style>
