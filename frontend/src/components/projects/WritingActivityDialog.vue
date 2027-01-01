<script setup lang="ts">
import { computed, ref } from 'vue'
import WritingLineChart from './WritingLineChart.vue'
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
const points = computed(() => series.value.days.map(row => ({ date: row.day, value: row.activity })))
const selected = computed(() => series.value.days.find(day => day.day === chosen.value) ?? series.value.days.at(-1))
const breakdown = computed(() => single.value && selected.value ? selected.value : series.value)
const measures = [
  { key: 'added', label: 'Добавлено' },
  { key: 'edited', label: 'Редактура' },
  { key: 'removed', label: 'Удалено' },
] as const
const format = (n: number) => locale.formatNumber(n, 2)
const signed = (n: number) => (n > 0 ? '+' : '') + format(n)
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
        <div><dt class="total-label">{{ t('Всего изменений') }}</dt><dd>{{ format(series.activity) }}</dd></div>
        <div><dt>{{ t('Изменение объёма') }}</dt><dd>{{ signed(series.net) }}</dd></div>
        <div><dt>{{ t('Активных дней') }}</dt><dd>{{ series.activeDays }}<small> / {{ series.days.length }}</small></dd></div>
      </dl>
      <WritingLineChart v-model:date="chosen" class="activity-chart" :points="points" mode="activity"
        unit="symbols" :label="t('Активность по дням')">
        <dl class="legend">
          <div v-for="m in measures" :key="m.key">
            <dt><i :class="m.key" aria-hidden="true" />{{ t(m.label) }}</dt>
            <dd>{{ format(selected[m.key]) }}</dd>
          </div>
        </dl>
      </WritingLineChart>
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
  --chart-color: color-mix(in srgb, var(--nf-color-success) 56%, #008979);
  --ink: color-mix(in srgb, var(--nf-color-success) 84%, #008c80);
  --edit: #8474dc;
  --cut: #ed9165;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.section-head, .owner { display: flex; align-items: center; justify-content: space-between; gap: .55rem; }
.section-head { flex-wrap: wrap; }
h3, p, dl, dd, ul { margin: 0; }
h3 { font-size: 1rem; font-weight: 650; }
.switch { display: inline-flex; gap: .12rem; padding: .18rem; border-radius: .65rem; background: var(--nf-color-surface-muted); }
.switch button { border: 0; margin: 0; background: transparent; cursor: pointer; color: inherit; }
.switch button { padding: .42rem .7rem; font: 600 .8rem/1.2 var(--nf-font-sans, sans-serif); border-radius: .49rem; }
.switch button[aria-pressed=true] { background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); color: var(--nf-color-primary); }
button:focus-visible { outline: 2px solid var(--nf-color-accent); outline-offset: 1px; }
.totals, .legend { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: .6rem; }
.totals { margin: 1.15rem 0 .45rem; }
dt, .note, .empty-note, .stages, small { color: var(--nf-color-text-muted); }
dt, .note, .empty-note, .stages { font-size: .82rem; }
dt { line-height: 1.3; }
dd { font-weight: 650; margin-top: .2rem; }
.totals dd { font-size: clamp(1.05rem, 5cqi, 1.58rem); letter-spacing: -.025em; }
.total-label::before {
  content: ''; display: inline-block; vertical-align: .22em; margin-inline-end: .38rem;
  width: 1rem; height: .19rem; border-radius: 1rem; background: var(--chart-color);
}
.totals small { font-size: .9rem; font-weight: 500; }
.activity-chart {
  --chart-height: clamp(7rem, 22vh, 10.25rem);
  margin: .55rem 0 1.15rem;
}
.added { background: var(--ink); }
.edited { background: var(--edit); }
.removed { background: var(--cut); }
.legend { margin-top: .65rem; padding-top: .65rem; border-top: 1px solid color-mix(in srgb, var(--nf-color-border) 52%, transparent); }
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
  .legend { grid-template-columns: 1fr; }
  .legend > div { display: flex; align-items: baseline; justify-content: space-between; }
}
</style>
