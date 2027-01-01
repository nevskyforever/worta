<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { calendarOutline, speedometerOutline, trophyOutline } from 'ionicons/icons'
import { UNIT_FACTORS } from '@/core/projects/units'
import WritingLineChart from './WritingLineChart.vue'

import { useLocaleStore } from '@/stores/locale'
import type { PureStatistics } from '@/core/statistics/types'
import type { Project, Statistics, StatisticsMetrics, UnitCode } from '@/types/api'

const props = withDefaults(
  defineProps<{
    statistics?: Statistics | PureStatistics | null
    project?: Project | null
    loading?: boolean
    error?: string | null
    fixedStageId?: string | null
  }>(),
  { statistics: null, project: null, loading: false, error: null, fixedStageId: null },
)

const emit = defineEmits<{ retry: [] }>()
const selectedEntityId = defineModel<string>('entityId', { default: '' })
const locale = useLocaleStore()
const t = locale.translate
const mode = ref<'total' | 'daily'>('total')
const date = ref<string>()
const historyOpen = ref(false)
watch(() => props.statistics?.entity_id, () => {
  date.value = undefined
  historyOpen.value = false
})

type MetricKey = keyof StatisticsMetrics
const labels = {
  entries_count: 'Записей',
  total: 'Всего написано',
  average_symbols_per_active_day: 'Среднее символов за активный день',
  average_symbols_per_entry: 'Среднее символов в записи',
  average_entries_per_active_day: 'Среднее записей за активный день',
  active_days: 'Активных дней',
  active_days_percent: 'Доля активных дней',
  current_streak: 'Текущий стрик',
  max_streak: 'Лучший стрик',
  best_day: 'Лучший день',
  best_weekday: 'Самый продуктивный день недели',
  freezes_used: 'Использовано заморозок',
  days_since_start: 'Дней с начала',
} satisfies Record<MetricKey, string>

const overview = ['total', 'average_symbols_per_active_day', 'active_days', 'current_streak'] as const
const groups = [
  { title: 'Темп работы', icon: speedometerOutline,
    keys: ['entries_count', 'average_symbols_per_entry', 'average_entries_per_active_day'] },
  { title: 'Регулярность', icon: calendarOutline,
    keys: ['days_since_start', 'active_days_percent', 'freezes_used'] },
  { title: 'Рекорды', icon: trophyOutline,
    keys: ['max_streak', 'best_weekday', 'best_day'] },
] as const

function formatMetric(key: MetricKey): string {
  const metrics = props.statistics?.metrics
  if (!metrics) return '—'
  if (key === 'best_day') {
    const value = metrics.best_day
    if (!value) return '—'
    return locale.formatDate(value.date)
  }
  if (key === 'best_weekday') {
    const value = metrics.best_weekday
    if (!value) return '—'
    const referenceMonday = new Date(2024, 0, 1 + value.weekday)
    return new Intl.DateTimeFormat(locale.localeTag, { weekday: 'long' }).format(referenceMonday)
  }
  if ((key === 'days_since_start' || key === 'active_days_percent') && !metrics.days_since_start) {
    const owner = props.statistics?.entity_id === props.project?.id
      ? props.project : props.project?.stages.find(stage => stage.id === props.statistics?.entity_id)
    if (!('current_streak' in metrics) || owner?.created_at === null) return '—'
  }
  const value = (metrics as Partial<StatisticsMetrics>)[key]
  if (typeof value !== 'number') return '—'
  if (key === 'total') return formatValue(value, props.statistics?.unit ?? 'symbols')
  if (key === 'average_entries_per_active_day' || key === 'active_days_percent') {
    const formatted = locale.formatNumber(value, 1)
    return key === 'active_days_percent' ? `${formatted}%` : formatted
  }
  return locale.formatNumber(value, 0)
}

function formatValue(value: number, unit: UnitCode): string {
  return locale.formatNumber(value, unit === 'symbols' ? 0 : 2)
}

// Work back from the actual balance so imported text is retained. The
// individually rounded page counts in the history are not additive.
const timeline = computed(() => {
  const stats = props.statistics
  if (!stats) return []
  const factor = UNIT_FACTORS[stats.unit]
  let laterSymbols = 0
  const rows = stats.timeline.map(item => ({ ...item, total: 0 }))
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!
    row.total = stats.metrics.total - laterSymbols / factor
    laterSymbols += row.symbols
  }
  return rows
})
const points = computed(() => timeline.value.map(row => ({
  date: row.date, value: mode.value === 'total' ? row.total : row.symbols,
})))
function signed(value: number) {
  return (value > 0 ? '+' : '') + locale.formatNumber(value, 2)
}
</script>

<template>
  <div class="statistics-workspace">
    <div class="workspace-columns">
      <slot />
      <section v-if="statistics || loading || error || (project?.stages.length && !fixedStageId)"
        class="statistics-panel" aria-labelledby="statistics-heading">
        <div class="statistics-heading">
          <h2 id="statistics-heading">{{ t('Статистика') }}</h2>
          <label v-if="project?.stages.length && !fixedStageId" class="statistics-entity" for="statistics-entity">
            <span>{{ t('Статистика по') }}</span>
            <select id="statistics-entity" v-model="selectedEntityId" :disabled="loading">
              <option value="">{{ t('Весь проект') }}</option>
              <option v-for="stage in project.stages" :key="stage.id" :value="stage.id">
                {{ stage.name }}
              </option>
            </select>
          </label>
          <button
            v-if="error"
            class="nf-button nf-button--secondary"
            type="button"
            :disabled="loading"
            @click="emit('retry')"
          >
            {{ t('Повторить') }}
          </button>
        </div>

        <div v-if="loading" class="statistics-state" role="status">
          <IonSpinner name="crescent" aria-hidden="true" />
          {{ t('Обновляем статистику…') }}
        </div>
        <p v-else-if="error" class="statistics-error" role="alert">{{ error }}</p>
        <div v-else-if="statistics" class="summary">
          <dl class="overview">
            <div v-for="key in overview" :key="key" :data-metric="key">
              <dt>{{ t(labels[key]) }}</dt>
              <dd>{{ formatMetric(key) }}
                <small v-if="key === 'total'">{{ locale.formatUnit(statistics.unit, statistics.metrics.total) }}</small>
              </dd>
            </div>
          </dl>
          <div class="groups">
            <section v-for="group in groups" :key="group.title" class="metric-group">
              <h3><IonIcon :icon="group.icon" aria-hidden="true" />{{ t(group.title) }}</h3>
              <dl>
                <div v-for="key in group.keys" :key="key" :data-metric="key">
                  <dt>{{ t(labels[key]) }}</dt>
                  <dd>{{ formatMetric(key) }}
                    <small v-if="key === 'best_day' && statistics.metrics.best_day">
                      {{ locale.formatNumber(statistics.metrics.best_day.symbols, 0) }}
                      {{ locale.formatUnit('symbols', statistics.metrics.best_day.symbols) }}
                    </small>
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </div>
      </section>
    </div>

    <template v-if="statistics && !loading && !error">
      <section v-if="timeline.length" :key="statistics.entity_id" class="timeline-layout">
        <div class="timeline-heading">
          <h3>{{ t('Динамика работы') }}</h3>
          <div class="modes" role="group" :aria-label="t('Динамика работы')">
            <button type="button" :aria-pressed="mode === 'total'" @click="mode = 'total'">{{ t('Объём текста') }}</button>
            <button type="button" :aria-pressed="mode === 'daily'" @click="mode = 'daily'">{{ t('По дням') }}</button>
          </div>
        </div>
        <WritingLineChart v-model:date="date" :points="points" :mode="mode"
          :unit="mode === 'total' ? statistics.unit : 'symbols'"
          :label="mode === 'total' ? t('График роста общего прогресса') : t('Прогресс по дням')" />
        <details class="history" @toggle="historyOpen = ($event.currentTarget as HTMLDetailsElement).open">
          <summary>{{ t('История по дням') }}</summary>
          <div v-if="historyOpen" class="timeline-list">
            <div class="timeline-labels">
              <span>{{ t('Дата') }}</span><span>{{ t('Изменение объёма') }}</span><span>{{ t('Объём текста') }}</span>
            </div>
            <div v-for="item in timeline" :key="item.date" class="timeline-row">
              <time :datetime="item.date">{{ locale.formatDate(item.date) }}</time>
              <span :class="{ decrease: item.symbols < 0 }">
                {{ signed(item.symbols) }} {{ locale.formatUnit('symbols', item.symbols) }}
                <small v-if="statistics.unit !== 'symbols'">{{ signed(item.value) }} {{ locale.formatUnit(statistics.unit, item.value) }}</small>
              </span>
              <strong>{{ formatValue(item.total, statistics.unit) }} {{ locale.formatUnit(statistics.unit, item.total) }}</strong>
            </div>
          </div>
        </details>
      </section>
      <p v-else class="statistics-empty">{{ t('Добавьте первую запись, чтобы увидеть динамику.') }}</p>
    </template>
  </div>
</template>

<style scoped>
.statistics-workspace {
  container-type: inline-size;
  margin-top: 1.25rem;
  color: var(--nf-color-text);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  --rule: color-mix(in srgb, var(--nf-color-border) 58%, transparent);
}
.statistics-workspace:has(.summary):has(.history-table-wrap) { container-name: activity-pair; }
.workspace-columns { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
.statistics-panel { min-width: 0; }
/* Size containment on either column prevents it from sharing the parent grid's
   rows. Measure the contents inside the two subgrids instead. */
.statistics-heading, .summary { container-type: inline-size; }
@container activity-pair (min-width: 59rem) {
  .workspace-columns { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .statistics-panel { display: flex; flex-direction: column; }
  .statistics-panel > .summary { flex: 1; padding: 1rem; }
  @supports (grid-template-rows: subgrid) {
    .workspace-columns { row-gap: 0; }
    /* Scope the pair on the parent. A mounted slot can lack Vue's slot
       attribute when the layout changes during a style-only update. */
    .workspace-columns > :deep(.progress-workspace), .workspace-columns > .statistics-panel {
      display: grid; grid-row: 1 / 3; grid-template-rows: subgrid; grid-template-columns: minmax(0, 1fr);
    }
    .workspace-columns > :deep(.progress-workspace > :first-child), .statistics-heading {
      align-self: first baseline;
    }
  }
}
h2, h3, dl, dd { margin: 0; }
.statistics-heading, .timeline-heading {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: var(--nf-space-2); margin-bottom: .65rem;
}
.statistics-heading h2 { font-size: 1.3rem; font-weight: 650; }
.statistics-entity { display: flex; align-items: center; gap: .75rem; min-width: 0; color: var(--nf-color-text-muted); font-size: .85rem; }
.statistics-entity select {
  min-width: 0; width: min(17rem, 40cqi); min-height: 2.4rem; padding: .45rem .7rem;
  border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface); color: var(--nf-color-text);
}
.statistics-state, .statistics-error, .statistics-empty, .summary, .timeline-layout {
  padding: clamp(1rem, 2.3cqi, 1.5rem); border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md); background: var(--nf-color-surface);
}
.statistics-state, .statistics-error, .statistics-empty {
  display: flex; gap: var(--nf-space-2); align-items: center; margin: 0; color: var(--nf-color-text-muted);
}
.statistics-state ion-spinner { width: 1.25rem; height: 1.25rem; }
.statistics-error { border-color: color-mix(in srgb, var(--nf-color-danger) 40%, var(--nf-color-border)); color: var(--nf-color-danger); }
.overview, .groups { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.overview { padding-bottom: 1.15rem; border-bottom: 1px solid var(--rule); }
.overview > div { display: flex; flex-direction: column; justify-content: space-between; gap: .4rem; padding-inline-end: 1rem; }
.overview > div + div { border-inline-start: 1px solid var(--rule); padding-inline-start: 1.3rem; }
dt, small, .timeline-labels { color: var(--nf-color-text-muted); line-height: 1.35; }
dt { font-size: .84rem; }
.overview dd { font-size: clamp(1.25rem, 2.75cqi, 1.8rem); font-weight: 650; letter-spacing: -.025em; }
.overview [data-metric=total] dd { color: var(--nf-color-primary); }
.overview small { font-size: .85rem; font-weight: 500; letter-spacing: normal; }
.groups { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 3.75cqi; padding-top: 1.15rem; }
h3 { display: flex; align-items: center; gap: .5rem; font-size: 1rem; font-weight: 650; }
h3 ion-icon { flex: none; font-size: 1.12rem; color: var(--nf-color-primary); }
.metric-group dl { margin-top: .5rem; }
.metric-group dl > div {
  display: flex; align-items: baseline; justify-content: space-between; gap: .8rem;
  padding-block: .52rem;
}
.metric-group dl > div + div { border-top: 1px solid var(--rule); }
.metric-group dl > div:last-child { padding-bottom: 0; }
.metric-group dd { flex: none; max-width: 56%; font-size: .9rem; font-weight: 600; text-align: end; }
.metric-group small, .timeline-row small { display: block; font-size: .78rem; font-weight: 400; margin-top: .16rem; }
.timeline-layout, .statistics-empty { margin-top: 1rem; }
.modes { display: inline-flex; gap: .12rem; padding: .18rem; border-radius: .65rem; background: var(--nf-color-surface-muted); }
.modes button {
  min-width: 0; background: transparent; padding: .45rem .8rem; border: 0; border-radius: .49rem;
  font-size: .82rem; font-weight: 600; color: inherit; cursor: pointer;
}
.modes button[aria-pressed=true] { background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); color: var(--nf-color-primary); }
.history { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--rule); }
summary { color: var(--nf-color-primary); font-size: .9rem; font-weight: 600; cursor: pointer; }
.timeline-list { margin-top: .65rem; max-height: 18rem; overflow: auto; font-size: .83rem; }
.timeline-labels, .timeline-row {
  display: grid; grid-template-columns: 1fr 1fr 1fr; align-items: center;
  gap: .75rem; padding: .55rem .25rem; text-align: end;
}
.timeline-labels { position: sticky; top: 0; background: var(--nf-color-surface); font-size: .78rem; }
.timeline-row { border-top: 1px solid var(--rule); }
.timeline-labels span:first-child, .timeline-row time { text-align: start; }
.decrease { color: color-mix(in srgb, var(--nf-color-danger) 76%, var(--nf-color-text)); }
@supports (grid-template-rows: subgrid) {
  @container (min-width: 53.01rem) {
    .groups { row-gap: 0; }
    .metric-group, .metric-group dl { display: grid; grid-template-rows: subgrid; }
    .metric-group { grid-row: span 4; }
    .metric-group dl { grid-row: span 3; }
  }
}
@container (max-width: 53rem) {
  .overview { padding-bottom: .85rem; }
  .groups { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; padding-top: .85rem; }
  .metric-group:last-child { grid-column: 1 / -1; padding-top: .85rem; border-top: 1px solid var(--rule); }
  .metric-group:last-child dl { display: grid; grid-template-columns: .75fr 1.3fr 1fr; gap: 1rem; }
  .metric-group:last-child dl > div { flex-direction: column; gap: .25rem; padding: 0; border: 0; }
  .metric-group:last-child dd { max-width: 100%; text-align: start; }
  .overview > div { padding-inline-end: .65rem; }
  .overview > div + div { padding-inline-start: .65rem; }
  .overview > div:last-child { padding-inline-end: 0; }
  .metric-group dt { font-size: .8125rem; }
  .metric-group dl > div { gap: .5rem; padding-block: .4rem; }
}
@container (max-width: 40rem) {
  .overview { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1.1rem 0; }
  .overview > div:nth-child(odd) { padding-inline-start: 0; border: 0; }
  .overview > div:nth-child(even) { padding-inline-end: 0; }
}
@container (max-width: 32rem) {
  .statistics-entity { width: 100%; }
  .statistics-entity select { flex: 1; width: auto; }
}
@container (max-width: 26rem) {
  .groups, .metric-group:last-child dl { display: block; }
  .metric-group + .metric-group { margin-top: 1.15rem; padding-top: 1.15rem; border-top: 1px solid var(--rule); }
  .metric-group dl > div, .metric-group:last-child dl > div { flex-direction: row; gap: .75rem; padding-block: .32rem; border: 0; }
  .metric-group:last-child dd { max-width: 56%; text-align: end; }
}
@container (max-width: 40rem) {
  .timeline-labels, .timeline-row { font-size: .75rem; gap: .45rem; }
}
</style>
