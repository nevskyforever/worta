<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import { chevronBackOutline, chevronForwardOutline } from 'ionicons/icons'
import { dateOfDay, dayNumber, lineChart, type DailyValue } from '@/core/statistics/lineChart'
import { useLocaleStore } from '@/stores/locale'
import type { UnitCode } from '@/types/api'

const props = defineProps<{
  points: DailyValue[]
  label: string
  unit: UnitCode
  mode: 'activity' | 'total' | 'daily'
}>()
const date = defineModel<string>('date')
const locale = useLocaleStore()
const t = locale.translate
const fillId = useId()
const chart = computed(() => lineChart(props.points, props.mode === 'total'))
const selected = computed(() => {
  const plot = chart.value
  if (!plot) return
  const day = date.value ? dayNumber(date.value) : plot.last
  return plot.pointAt(day >= plot.first && day <= plot.last ? day : plot.last)
})
const hoverDay = ref<number>()
watch(chart, () => { hoverDay.value = undefined })
const preview = computed(() => hoverDay.value == null ? undefined : chart.value?.pointAt(hoverDay.value))
const tickFormat = computed(() => new Intl.NumberFormat(locale.localeTag, {
  notation: 'compact', maximumSignificantDigits: 3,
}))
const dates = computed(() => {
  const plot = chart.value
  if (!plot) return []
  const span = plot.last - plot.first
  const format = new Intl.DateTimeFormat(locale.localeTag, span >= 365
    ? { month: 'short', year: '2-digit', timeZone: 'UTC' }
    : { day: 'numeric', month: 'short', timeZone: 'UTC' })
  const divisions = span >= 6 ? 4 : span >= 2 ? 2 : 1
  return Array.from({ length: span ? divisions + 1 : 1 }, (_, index) => {
    const day = plot.first + Math.round(index * span / divisions)
    return {
      x: plot.x(day), text: format.format(new Date(dateOfDay(day))),
      minor: divisions === 4 && index % 2 !== 0,
    }
  })
})
const markers = computed(() => {
  const plot = chart.value
  if (!plot || props.points.length > 32) return []
  return props.points.filter(row => row.value || props.points.length <= 8)
    .map(row => plot.pointAt(dayNumber(row.date)))
})

function amount(value: number) {
  const sign = props.mode === 'daily' && value > 0 ? '+' : ''
  return sign + locale.formatNumber(value, 2) + ' ' + locale.formatUnit(props.unit, value)
}

function choose(day: number) {
  const plot = chart.value
  if (!plot) return
  hoverDay.value = undefined
  date.value = dateOfDay(Math.max(plot.first, Math.min(day, plot.last)))
}

function move(event: KeyboardEvent) {
  if (!selected.value || !chart.value) return
  const day = selected.value.day
  const keys: Record<string, number> = {
    ArrowLeft: day - 1, ArrowRight: day + 1, ArrowDown: day - 1, ArrowUp: day + 1,
    Home: chart.value.first, End: chart.value.last,
  }
  const next = keys[event.key]
  if (typeof next !== 'number') return
  event.preventDefault()
  choose(next)
}

function pointerDay(event: MouseEvent) {
  const plot = chart.value!
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / (rect.width || 1)))
  return plot.first + Math.round(fraction * (plot.last - plot.first))
}
</script>

<template>
  <div v-if="chart && selected" class="writing-line">
    <div class="graph">
      <div class="axis" aria-hidden="true">
        <span v-for="tick in chart.ticks" :key="tick">{{ tickFormat.format(tick) }}</span>
      </div>
      <div class="plot">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" :aria-label="label">
          <defs>
            <linearGradient :id="fillId" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="currentColor" stop-opacity=".22" />
              <stop offset="100%" stop-color="currentColor" stop-opacity=".025" />
            </linearGradient>
          </defs>
          <line v-for="tick in chart.ticks" :key="tick" :class="{ baseline: tick === 0 }"
            x1="0" x2="100" :y1="chart.y(tick)" :y2="chart.y(tick)" vector-effect="non-scaling-stroke" />
          <template v-if="chart.last !== chart.first">
            <polygon :fill="'url(#' + fillId + ')'" :points="'0,' + chart.zero + ' ' + chart.path + ' 100,' + chart.zero" />
            <polyline :points="chart.path" vector-effect="non-scaling-stroke" />
          </template>
        </svg>
        <span v-for="point in markers" :key="point.day" aria-hidden="true" class="dot"
          :class="{ negative: point.value < 0 }" :style="{ left: point.x + '%', top: point.y + '%' }" />
        <span class="guide" :style="{ left: selected.x + '%' }" aria-hidden="true" />
        <span class="dot selected" aria-hidden="true" :class="{ negative: selected.value < 0 }"
          :style="{ left: selected.x + '%', top: selected.y + '%' }" />
        <div v-if="chart.first !== chart.last" class="picker" role="slider" tabindex="0"
          :aria-label="label" :aria-valuemin="1" :aria-valuemax="chart.last - chart.first + 1"
          :aria-valuenow="selected.day - chart.first + 1"
          :aria-valuetext="locale.formatDate(selected.date) + ', ' + amount(selected.value)"
          @keydown="move" @click="choose(pointerDay($event))"
          @pointermove="hoverDay = $event.pointerType === 'mouse' ? pointerDay($event) : undefined"
          @pointerleave="hoverDay = undefined" />
        <template v-if="preview">
          <span class="guide preview" aria-hidden="true" :style="{ left: preview.x + '%' }" />
          <span class="dot" aria-hidden="true" :style="{ left: preview.x + '%', top: preview.y + '%' }" />
          <div class="tooltip" aria-hidden="true" :class="{ right: preview.x > 50 }"
            :style="{ left: preview.x + '%', top: preview.y > 50 ? '5%' : '52%' }">
            {{ locale.formatDate(preview.date) }}<strong>{{ amount(preview.value) }}</strong>
          </div>
        </template>
      </div>
      <div class="dates" aria-hidden="true">
        <span v-for="mark in dates" :key="mark.x" :class="{ minor: mark.minor }"
          :style="{ left: mark.x + '%', transform: 'translateX(-' + mark.x + '%)' }">{{ mark.text }}</span>
      </div>
    </div>
    <section class="day-detail">
      <div class="readout">
        <div class="date-picker">
          <button type="button" :disabled="selected.day === chart.first" :aria-label="t('Предыдущий день')"
            @click="choose(selected.day - 1)"><IonIcon :icon="chevronBackOutline" aria-hidden="true" /></button>
          <time :datetime="selected.date">{{ locale.formatDate(selected.date) }}</time>
          <button type="button" :disabled="selected.day === chart.last" :aria-label="t('Следующий день')"
            @click="choose(selected.day + 1)"><IonIcon :icon="chevronForwardOutline" aria-hidden="true" /></button>
        </div>
        <strong aria-live="polite" :class="{ negative: selected.value < 0 }">
          <span class="visually-hidden">{{ locale.formatDate(selected.date) }} </span>{{ amount(selected.value) }}
        </strong>
      </div>
      <slot />
    </section>
  </div>
</template>

<style scoped>
.writing-line {
  --line: var(--chart-color, var(--nf-color-primary));
  container-type: inline-size;
  font-variant-numeric: tabular-nums;
}
.graph {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: .75rem .9rem;
  padding: 1.1rem .5rem 1rem 0;
  color: var(--nf-color-text-muted);
  font-size: .75rem;
}
.axis { display: flex; flex-direction: column; justify-content: space-between; text-align: end; line-height: 1; margin-block: -.375rem; }
.plot { position: relative; height: var(--chart-height, clamp(9rem, 24vh, 12rem)); color: var(--line); }
svg, .picker { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
line { stroke: var(--nf-color-border); stroke-width: 1; stroke-dasharray: 3 4; opacity: .6; }
line.baseline { stroke-dasharray: none; opacity: 1; }
polyline { fill: none; stroke: currentColor; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
.picker { cursor: crosshair; touch-action: pan-y; }
.picker:focus-visible, button:focus-visible { outline: 2px solid var(--nf-color-focus); outline-offset: 4px; }
.guide { position: absolute; inset-block: 0; border-left: 1px dashed currentColor; opacity: .55; }
.guide.preview { opacity: .3; }
.dot {
  position: absolute; width: .43rem; height: .43rem;
  transform: translate(-50%, -50%); border-radius: 50%;
  border: 1.5px solid currentColor; background: var(--nf-color-surface);
}
.dot.selected {
  width: .8rem; height: .8rem; background: currentColor; border: 2px solid var(--nf-color-surface);
  box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 16%, transparent);
}
.negative { color: color-mix(in srgb, var(--nf-color-danger) 76%, var(--nf-color-text)); }
.dot, .guide, .tooltip { pointer-events: none; }
.tooltip {
  position: absolute; z-index: 1; padding: .5rem .7rem;
  max-width: 49%; transform: translateX(.35rem);
  background: var(--nf-color-surface); color: var(--nf-color-text-muted);
  border-radius: var(--nf-radius-sm); box-shadow: var(--nf-shadow-card); overflow-wrap: anywhere;
}
.tooltip.right { transform: translateX(calc(-100% - .35rem)); }
.tooltip strong { display: block; color: var(--nf-color-text); font-size: .85rem; margin-top: .2rem; }
.dates { position: relative; grid-column: 2; height: 1em; }
.dates span { position: absolute; white-space: nowrap; line-height: 1; }
.day-detail { padding: .65rem .85rem; border-radius: var(--nf-radius-sm); background: var(--nf-color-surface-muted); font-size: .89rem; }
.readout, .date-picker { display: flex; gap: .55rem; align-items: center; justify-content: space-between; }
.readout { flex-wrap: wrap; }
.date-picker time { font-weight: 600; text-align: center; min-width: 8.5rem; }
button {
  display: grid; place-items: center; flex-shrink: 0;
  width: 2rem; height: 2rem; padding: 0; border: 0; border-radius: 50%;
  color: var(--nf-color-primary); background: var(--nf-color-surface); cursor: pointer;
}
ion-icon { font-size: 1.05rem; }
button:disabled { opacity: .4; cursor: default; }
button:enabled:hover { background: var(--nf-color-primary-soft); }
@container (max-width: 31rem) {
  .dates .minor { display: none; }
  .date-picker time { min-width: 0; }
}
@container (max-width: 24rem) {
  .date-picker { width: 100%; }
  button { width: 2.35rem; height: 2.35rem; }
  .readout { justify-content: center; }
  .graph { gap: .65rem; font-size: .7rem; }
}
@container (max-width: 18rem) {
  .dates span:not(:first-child):not(:last-child) { display: none; }
}
</style>
