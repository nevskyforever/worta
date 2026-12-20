import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import AdminMonitoring from './AdminMonitoring.vue'
import { monitorWords } from './monitorCopy'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/api/admin', () => ({ authorized: request }))
enableAutoUnmount(afterEach)
afterEach(() => { request.mockReset() })

const start = 1_800_000_123
const timestamp = start + 86400
const until = timestamp - 123
const clock = (at: number, tag: string) => new Date(at * 1000).toLocaleString(tag, { hour: '2-digit', minute: '2-digit' })
const snapshot = {
  start, timestamp, sampled: timestamp, step: 900, bucket: 3600,
  total: 10, new: 3, enabled: 8, waiting: 2, blocked: 0,
  registrations: [7, ...Array(23).fill(8), 10],
  host: { sampled_at: timestamp, cpu: [[timestamp, 24]] },
  api: { latency: 42, requests: 154, errors: 0, coverage: 2880 },
}
const enabled = {
  ...snapshot, activity_enabled: true, activity_mode: 'aggregate_v2',
  activity_until: until, activity_partial: false, unique: 7, recent: 1,
  activity: [6, ...Array(22).fill(0), 2], last_hour: [1, ...Array(10).fill(0), 1],
}
const disabled = {
  ...snapshot, activity_enabled: false, activity_mode: null,
  unique: null, recent: null, activity: [], last_hour: [],
}
const words = monitorWords('ru')

function setup() {
  const pinia = createPinia()
  const locale = useLocaleStore(pinia)
  locale.language = 'ru'
  const panel = mount(AdminMonitoring, {
    global: {
      plugins: [pinia],
      stubs: {
        IonIcon: true,
        MetricChart: {
          props: ['series', 'title', 'labels'],
          template: '<div class="chart" :aria-label="title" :data-count="labels.length" :data-values="JSON.stringify(series[0].values)" :data-start="labels[0]" :data-end="labels.at(-1)"></div>',
        },
      },
    },
  })
  return { panel, locale }
}

it.each([
  ['disabled', disabled],
  ['disabled with stale counts', { ...enabled, activity_enabled: false }],
  ['older server with historical counts', { ...snapshot, unique: 6, recent: 2, activity: [6], last_hour: [2] }],
  ['older server with the flag enabled', { ...enabled, activity_mode: undefined }],
  ['previous server with rounded estimates', { ...enabled, activity_mode: 'aggregate_v1', unique: 10, recent: 5 }],
  ['unrecognized mode', { ...enabled, activity_mode: 'legacy' }],
  ['non-boolean flag', { ...enabled, activity_enabled: 'true' }],
  ['missing partial flag', { ...enabled, activity_partial: undefined }],
  ['missing count', { ...enabled, unique: undefined }],
  ['negative count', { ...enabled, recent: -1 }],
  ['fractional count', { ...enabled, unique: 1.5 }],
  ['unsafe count', { ...enabled, unique: Number.MAX_SAFE_INTEGER + 1 }],
  ['non-numeric sample', { ...enabled, activity: ['1', ...enabled.activity.slice(1)] }],
  ['negative sample', { ...enabled, last_hour: [-1, ...enabled.last_hour.slice(1)] }],
  ['fractional sample', { ...enabled, activity: [5.5, ...enabled.activity.slice(1)] }],
  ['truncated period', { ...enabled, activity: enabled.activity.slice(1) }],
  ['truncated hour', { ...enabled, last_hour: enabled.last_hour.slice(1) }],
  ['missing interval end', { ...enabled, activity_until: null }],
  ['incomplete interval', { ...enabled, activity_until: timestamp }],
  ['outdated interval', { ...enabled, activity_until: until - 300 }],
])('shows registrations and technical metrics without activity when %s', async (_, result) => {
  request.mockResolvedValueOnce(result)
  const { panel, locale } = setup()
  expect(panel.findAll('.kpi')).toHaveLength(2)
  await flushPromises()
  expect(request).toHaveBeenCalledWith('/api/v1/admin/monitoring?span=24h', expect.objectContaining({ cache: 'no-store' }))
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', '42 мс'])
  expect(panel.get('.metrics-summary').text()).toContain('+3 за период')
  expect(panel.get('.resources').text()).toContain('24 %')
  expect(panel.get('.services').text()).toContain('154')
  expect(panel.text()).not.toContain(words.activity)
  expect(panel.text()).not.toContain(words.active)
  expect(panel.get('.usage h2').text()).toBe(words.registrations)
  expect(panel.get('.usage .chart').attributes('data-count')).toBe('24')
  expect(panel.get('.usage .chart').attributes('data-values')).toBe(JSON.stringify([1, ...Array(22).fill(0), 2]))
  expect(panel.get('.usage .chart').attributes('data-start')).toBe(clock(start, locale.localeTag))
})

it('shows exact counts in each locale and uses the completed interval for activity only', async () => {
  request.mockResolvedValueOnce(enabled)
  const { panel, locale } = setup()
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', '7', '1', '42 мс'])
  const chart = panel.get('.usage .chart')
  expect(chart.attributes('data-values')).toBe(JSON.stringify(enabled.activity))
  expect(chart.attributes('data-start')).toBe(clock(until - 86400, locale.localeTag))
  expect(chart.attributes('data-end')).toBe(clock(until - 3600, locale.localeTag))
  expect(panel.get('.usage').text()).not.toContain(words.incomplete)
  expect(panel.findAll('.kpi .activity-spark')[1]!.findAll('.zero')).toHaveLength(10)
  for (const { code } of SUPPORTED_LANGUAGES) {
    locale.language = code
    await flushPromises()
    const copy = monitorWords(code)
    const cards = panel.findAll('.kpi').slice(1, 3)
    expect(cards[0]!.text()).toContain(copy.through + ' ' + clock(until, locale.localeTag))
    expect(cards[1]!.text()).toContain(clock(until - 300, locale.localeTag) + ' – ' + clock(until, locale.localeTag))
    for (const card of cards) expect(card.text()).not.toContain('%')
    expect(panel.get('.usage').text()).toContain(copy.activity)
    expect(panel.get('.usage h2').text()).toBe(copy.users)
    if (code !== 'ru') {
      expect(copy.through).not.toBe(words.through)
      expect(copy.incomplete).not.toBe(words.incomplete)
      expect(copy.observed).not.toBe(words.observed)
      expect(copy.users).not.toBe(words.users)
      expect(copy.activity).not.toBe(words.activity)
    }
  }
})

it('shows true zero totals and baseline markers even when the entire period is quiet', async () => {
  request.mockResolvedValueOnce({
    ...enabled, unique: 0, recent: 0, activity: Array(24).fill(0), last_hour: Array(12).fill(0),
  })
  const { panel } = setup()
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', '0', '0', '42 мс'])
  expect(panel.findAll('.usage .zero')).toHaveLength(24)
  expect(panel.findAll('.activity-spark .zero')).toHaveLength(36)
  expect(panel.get('.usage').text()).not.toContain(words.incomplete)
  expect(panel.find('.usage .nodata').exists()).toBe(false)
})

it.each([0, 1])('keeps a single %i visible next to gaps without inventing a total', async (count) => {
  const series = [...Array(11).fill(null), count]
  request.mockResolvedValueOnce({
    ...enabled, activity_partial: true, unique: null, recent: count,
    activity: [...Array(12).fill(null), ...series], last_hour: series,
  })
  const { panel } = setup()
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', '—', String(count), '42 мс'])
  expect(panel.findAll('.kpi')[1]!.text()).toContain(words.incomplete)
  const sparks = panel.findAll('.activity-spark')
  expect(sparks.map(spark => spark.findAll('span').length)).toEqual([24, 12])
  for (const spark of sparks) {
    expect(spark.findAll('i')).toHaveLength(1)
    if (count === 0) expect(spark.get('span:last-child i').classes()).toContain('zero')
    else expect(spark.get('span:last-child i').attributes('style')).toContain('height: 100%')
  }
  const usage = panel.get('.usage')
  expect(usage.get('.chart').attributes('data-values')).toBe(JSON.stringify([...Array(23).fill(null), count]))
  expect(usage.findAll('.zero')).toHaveLength(count === 0 ? 1 : 0)
  expect(usage.text()).toContain(words.incomplete)
})

it.each([0, 1])('shows %i from the first observed five minutes within the partial day', async (count) => {
  request.mockResolvedValueOnce({
    ...enabled, activity_partial: true, unique: count, recent: count,
    activity: [...Array(23).fill(null), count], last_hour: [...Array(11).fill(null), count],
  })
  const { panel } = setup()
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', String(count), String(count), '42 мс'])
  expect(panel.findAll('.kpi')[1]!.text()).toContain(words.observed)
  expect(panel.get('.usage').text()).toContain(words.incomplete)
  expect(panel.get('.usage').text()).toContain(words.observed)
  expect(panel.find('.usage .chart').exists()).toBe(true)
})

it('marks a partial history and never substitutes zero for unknown samples or totals', async () => {
  request.mockResolvedValueOnce({
    ...enabled, activity_partial: true, unique: null, recent: null,
    activity: Array(24).fill(null), last_hour: Array(12).fill(null),
  })
  const { panel } = setup()
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b').map(item => item.text())).toEqual(['10', '—', '—', '42 мс'])
  for (const card of panel.findAll('.kpi').slice(1, 3)) {
    expect(card.find('.activity-spark').exists()).toBe(false)
  }
  const usage = panel.get('.usage')
  expect(usage.get('h2').text()).toBe(words.users)
  expect(usage.find('.chart').exists()).toBe(false)
  expect(usage.get('.nodata').text()).toBe(words.unknown)
  expect(usage.text()).toContain(words.incomplete)
  expect(usage.text()).toContain(words.activity)
})

it('removes activity details on disable and preserves gaps after re-enabling counts', async () => {
  request.mockResolvedValueOnce(enabled).mockResolvedValueOnce(disabled)
    .mockResolvedValueOnce({ ...enabled, recent: null, last_hour: Array(12).fill(null) })
  const { panel } = setup()
  await flushPromises()
  await panel.findAll('.kpi')[1]!.trigger('click')
  expect(panel.get('.detail').text()).toBe(words.activity)
  await panel.get('.reload').trigger('click')
  await flushPromises()
  expect(panel.find('.detail').exists()).toBe(false)
  expect(panel.findAll('.kpi')).toHaveLength(2)
  expect(panel.get('.usage .chart').attributes('aria-label')).toBe(words.registrations)
  await panel.get('.reload').trigger('click')
  await flushPromises()
  expect(panel.findAll('.kpi .k-value b')[2]!.text()).toBe('—')
  expect(panel.get('.usage .chart').attributes('aria-label')).toBe(words.users)
  expect(panel.find('.detail').exists()).toBe(false)
})

it('does not draw false registrations from an inconsistent cumulative series', async () => {
  request.mockResolvedValueOnce({ ...disabled, registrations: [7, 9, ...Array(22).fill(8), 10] })
  const { panel } = setup()
  await flushPromises()
  expect(panel.find('.usage .chart').exists()).toBe(false)
  expect(panel.get('.usage .nodata').text()).toBe(words.unknown)
  expect(panel.get('.services').text()).toContain('154')
})
