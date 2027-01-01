<script setup lang="ts">
import { computed, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { chevronBackOutline, chevronForwardOutline } from 'ionicons/icons'
import { writingActivitySummary, type WritingActivityDay } from '@/core/statistics/writingActivity'
import { useLocaleStore } from '@/stores/locale'
import GameDetailDialog from '../game/GameDetailDialog.vue'

const props = defineProps<{ activity?: WritingActivityDay[] }>()
const emit = defineEmits<{ close: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const period = ref<7 | 30>(7)
const chosen = ref<string>()
const single = ref(false)
const series = computed(() => writingActivitySummary(props.activity ?? [], period.value))
const selectedIndex = computed(() => {
  const index = series.value.days.findIndex(day => day.day === chosen.value)
  return index < 0 ? series.value.days.length - 1 : index
})
const selected = computed(() => series.value.days[selectedIndex.value])
const breakdown = computed(() => single.value && selected.value ? selected.value : series.value)
const measures = [
  { key: 'added', label: 'Добавлено' },
  { key: 'edited', label: 'Редактура' },
  { key: 'removed', label: 'Удалено' },
] as const
const format = (n: number) => locale.formatNumber(n, 2)
const signed = (n: number) => (n > 0 ? '+' : '') + format(n)
const dayFormat = computed(() => new Intl.DateTimeFormat(locale.localeTag, {
  day: 'numeric', month: 'short', timeZone: 'UTC',
}))
const tickFormat = computed(() => new Intl.NumberFormat(locale.localeTag, {
  notation: 'compact', maximumFractionDigits: 1,
}))
const ceiling = computed(() => {
  const peak = Math.max(1, ...series.value.days.map(day => day.activity))
  const step = 10 ** Math.floor(Math.log10(peak))
  return Math.ceil(peak / step) * step
})
const ticks = computed(() => [ceiling.value, ceiling.value / 2, 0].map(n => tickFormat.value.format(n)))
const marks = computed(() => {
  const days = series.value.days
  if (!days.length) return []
  const indices = [0, Math.floor((days.length - 1) / 2), days.length - 1]
  return indices.map(i => dayFormat.value.format(new Date(days[i]!.day + 'T00:00:00Z')))
})
function description(day: WritingActivityDay) {
  return [locale.formatDate(day.day), ...measures.map(m => t(m.label) + ' ' + format(day[m.key]))].join(', ')
}
function move(event: KeyboardEvent, index: number) {
  const last = series.value.days.length - 1
  const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key]
  if (next === undefined) return
  event.preventDefault()
  const bars = (event.currentTarget as HTMLElement).parentElement?.querySelectorAll('button')
  bars?.[Math.min(last, Math.max(0, next))]?.focus()
}
</script>

<template>
  <GameDetailDialog class="activity-dialog" :title="t('Писательская активность')" @close="emit('close')">
    <p v-if="!selected" role="status">{{ t('Подробная статистика недоступна.') }}</p>
    <div v-else class="activity-panel">
      <div class="section-head">
        <h3>{{ t('Активность по дням') }}</h3>
        <div class="switch" role="group" :aria-label="t('Период')">
          <button v-for="n in ([7, 30] as const)" :key="n" type="button" :aria-pressed="period === n"
            @click="period = n; chosen = undefined">{{ n === 7 ? t('7 дней') : t('30 дней') }}</button>
        </div>
      </div>
      <dl class="totals">
        <div><dt>{{ t('Всего изменений') }}</dt><dd>{{ format(series.activity) }}</dd></div>
        <div><dt>{{ t('Изменение объёма') }}</dt><dd>{{ signed(series.net) }}</dd></div>
        <div><dt>{{ t('Активных дней') }}</dt><dd>{{ series.activeDays }}<small> / {{ series.days.length }}</small></dd></div>
      </dl>
      <figure class="chart">
        <figcaption>{{ t('Символы') }}</figcaption>
        <div class="axis" aria-hidden="true"><span v-for="(label, i) in ticks" :key="i">{{ label }}</span></div>
        <div class="bars" :class="{ dense: period === 30 }" role="group" :aria-label="t('Активность по дням')">
          <button v-for="(day, i) in series.days" :key="day.day" type="button" class="column"
            :aria-label="description(day)" :aria-pressed="day.day === selected.day" :tabindex="day.day === selected.day ? 0 : -1"
            :title="description(day)" @focus="chosen = day.day" @click="chosen = day.day" @keydown="move($event, i)">
            <span class="stack" :class="{ empty: !day.activity }" aria-hidden="true"
              :style="{ height: (day.activity / ceiling * 100) + '%' }">
              <span v-for="m in measures" :key="m.key" :class="m.key" :style="{ flexGrow: day[m.key] }" />
            </span>
          </button>
        </div>
        <div class="dates" aria-hidden="true"><span v-for="(label, i) in marks" :key="i">{{ label }}</span></div>
      </figure>
      <section class="day-detail" aria-live="polite">
        <div class="section-head">
          <div class="date-picker">
            <button type="button" :disabled="selectedIndex === 0" :aria-label="t('Предыдущие дни')"
              @click="chosen = series.days[selectedIndex - 1]?.day">
              <IonIcon :icon="chevronBackOutline" aria-hidden="true" />
            </button>
            <strong>{{ locale.formatDate(selected.day) }}</strong>
            <button type="button" :disabled="selectedIndex === series.days.length - 1" :aria-label="t('Следующие дни')"
              @click="chosen = series.days[selectedIndex + 1]?.day">
              <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
            </button>
          </div>
          <span>{{ format(selected.activity) }} {{ locale.formatUnit('symbols', selected.activity) }}</span>
        </div>
        <dl class="legend">
          <div v-for="m in measures" :key="m.key">
            <dt><i :class="m.key" aria-hidden="true" />{{ t(m.label) }}</dt>
            <dd>{{ format(selected[m.key]) }}</dd>
          </div>
        </dl>
      </section>
      <p v-if="series.edited" class="note">{{ t('Объём редактуры указан без учёта прироста и сокращений.') }}</p>
      <div class="section-head">
        <h3>{{ t('Проекты и этапы') }}</h3>
        <div class="switch" role="group" :aria-label="t('Проекты и этапы')">
          <button type="button" :aria-pressed="!single" @click="single = false">{{ t('За период') }}</button>
          <button type="button" :aria-pressed="single" @click="single = true">{{ t('За день') }}</button>
        </div>
      </div>
      <p v-if="!breakdown.projects.length" class="empty-note">
        {{ single ? t('В этот день нет записей.') : t('Пока нет записей за этот период.') }}
      </p>
      <ul v-else class="projects">
        <li v-for="project in breakdown.projects" :key="project.id">
          <div class="owner">
            <b>{{ project.name }}</b><strong>{{ format(project.activity) }} {{ locale.formatUnit('symbols', project.activity) }}</strong>
          </div>
          <div class="share" aria-hidden="true">
            <span v-for="m in measures" :key="m.key" :class="m.key" :style="{ width: (100 * project[m.key] / breakdown.activity) + '%' }" />
          </div>
          <ul v-if="project.stages.length" class="stages">
            <li v-for="stage in project.stages" :key="stage.id" class="owner">
              <span>{{ stage.name }}</span><span>{{ format(stage.activity) }} {{ locale.formatUnit('symbols', stage.activity) }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </div>
  </GameDetailDialog>
</template>

<style scoped>
.activity-dialog.game-detail { width: 38rem; }
.activity-panel {
  --ink: color-mix(in srgb, var(--nf-color-success) 84%, #008c80);
  --edit: #8474dc;
  --cut: #ed9165;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.section-head, .owner, .dates { display: flex; align-items: center; justify-content: space-between; gap: .55rem; }
.section-head { flex-wrap: wrap; }
h3, p, dl, dd, ul { margin: 0; }
h3 { font-size: 1rem; font-weight: 650; }
.switch { display: inline-flex; gap: .12rem; padding: .18rem; border-radius: .65rem; background: var(--nf-color-surface-muted); }
.switch button, .column { border: 0; margin: 0; background: transparent; cursor: pointer; color: inherit; }
.switch button { padding: .42rem .7rem; font: 600 .8rem/1.2 var(--nf-font-sans, sans-serif); border-radius: .49rem; }
.switch button[aria-pressed=true] { background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); color: var(--nf-color-primary); }
button:focus-visible { outline: 2px solid var(--nf-color-accent); outline-offset: 1px; }
.totals, .legend { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: .6rem; }
.totals { margin: 1.15rem 0 .45rem; }
dt, .axis, .dates, figcaption, .note, .empty-note, .stages, small { color: var(--nf-color-text-muted); }
dt, .note, .empty-note, .stages { font-size: .82rem; }
dt { line-height: 1.3; }
dd { font-weight: 650; margin-top: .2rem; }
.totals dd { font-size: clamp(1.05rem, 5cqi, 1.58rem); letter-spacing: -.025em; }
.totals small { font-size: .9rem; font-weight: 500; }
.chart { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: .45rem .65rem; margin: .85rem 0 1rem; font-size: .75rem; }
figcaption { grid-column: 1 / -1; }
.axis { display: flex; flex-direction: column; justify-content: space-between; text-align: end; line-height: 1; margin-block: -.35rem; }
.bars {
  display: flex;
  height: clamp(7rem, 25vh, 10.5rem);
  border-block: 1px solid var(--nf-color-border);
  background: linear-gradient(var(--nf-color-border), var(--nf-color-border)) center / 100% 1px no-repeat;
}
.column {
  flex: 1; min-width: 0; height: 100%; padding: 0;
  display: flex; justify-content: center; align-items: flex-end;
  border-radius: .32rem .32rem 0 0;
}
.column[aria-pressed=true] { background: color-mix(in srgb, var(--ink) 12%, transparent); }
.stack {
  display: flex; flex-direction: column-reverse; flex: none;
  width: min(60%, 2.45rem); min-height: 3px; border-radius: .45rem .45rem 0 0; overflow: hidden;
  opacity: .76;
}
.dense .stack { width: 72%; border-radius: .2rem .2rem 0 0; }
.column[aria-pressed=true] .stack, .column:hover .stack { opacity: 1; }
.stack.empty { background: var(--nf-color-border); }
.column[aria-pressed=true] .stack.empty { background: var(--ink); }
.added { background: var(--ink); }
.edited { background: var(--edit); }
.removed { background: var(--cut); }
.stack .added { background: linear-gradient(165deg, color-mix(in srgb, var(--ink) 77%, #69edba), var(--ink)); }
.dates { grid-column: 2; }
.day-detail { padding: .8rem .95rem; margin-bottom: 1rem; border-radius: var(--nf-radius-md); background: var(--nf-color-surface-muted); font-size: .9rem; }
.date-picker { display: flex; align-items: center; gap: .55rem; }
.date-picker button {
  display: grid; place-items: center; flex-shrink: 0;
  width: 2rem; height: 2rem; padding: 0; border: 0; border-radius: 50%;
  color: var(--nf-color-primary); background: var(--nf-color-surface); cursor: pointer;
}
.date-picker ion-icon { font-size: 1.05rem; }
.date-picker button:disabled { opacity: .4; cursor: default; }
.date-picker button:enabled:hover { background: var(--nf-color-primary-soft); }
.legend { margin-top: .7rem; }
.legend i { display: inline-block; vertical-align: .04em; width: .62rem; height: .62rem; margin-inline-end: .38rem; border-radius: .19rem; }
.note { margin: -.45rem 0 1rem; }
.empty-note { padding-block: 1rem .25rem; }
ul { padding: 0; list-style: none; }
.projects > li { padding-top: .9rem; font-size: .9rem; }
.owner { align-items: baseline; }
.owner > :last-child { text-align: end; flex: none; max-width: 48%; }
.share { display: flex; height: .38rem; border-radius: 1rem; overflow: hidden; background: var(--nf-color-surface-muted); margin: .4rem 0; }
.stages { padding-inline-start: .7rem; border-inline-start: 2px solid var(--nf-color-border); }
.stages li + li { margin-top: .3rem; }
@container (max-width: 24rem) {
  dt, .stages { font-size: .75rem; }
  .legend, .totals { gap: .35rem; }
  .totals > div { display: flex; flex-direction: column; justify-content: space-between; }
  .day-detail { padding-inline: .7rem; }
  .date-picker { width: 100%; justify-content: space-between; }
  .date-picker button { width: 2.4rem; height: 2.4rem; }
  .legend { grid-template-columns: 1fr; }
  .legend > div { display: flex; align-items: baseline; justify-content: space-between; }
}
</style>
