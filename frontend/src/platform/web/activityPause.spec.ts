import { enableAutoUnmount, flushPromises, mount, shallowMount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import AdminMonitoring from '@/components/admin/AdminMonitoring.vue'
import { monitorWords } from '@/components/admin/monitorCopy'
import WebAccountPage from '@/pages/WebAccountPage.vue'
import { useLocaleStore } from '@/stores/locale'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/api/admin', () => ({ authorized: request }))
vi.mock('@/platform/web/webAccountSession', () => ({ webAccountSession: () => ({ status: 'unlocked' }) }))
vi.mock('@/platform/web/webSettingsAdapter', () => ({ webSettingsKey: Symbol(), webSettingsAdapter: () => ({}) }))
enableAutoUnmount(afterEach)
afterEach(() => {
  vi.restoreAllMocks()
  request.mockReset()
})

it('does not install global input observers in an unlocked web workspace', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'web-workspace', path: '/cloud', meta: { webAccount: true }, component: WebAccountPage },
  ] })
  await router.push('/cloud')
  const listeners = vi.spyOn(window, 'addEventListener')
  shallowMount(WebAccountPage, { global: { plugins: [createPinia(), router] } })
  await flushPromises()
  const input = listeners.mock.calls.filter(([name]) => ['keydown', 'pointerdown', 'wheel'].includes(name))
  expect(input).toHaveLength(0)
})

const snapshot = {
  timestamp: 86400, start: 0, sampled: 86400, step: 900, bucket: 3600,
  total: 10, new: 3, enabled: 8, waiting: 2, blocked: 0,
  registrations: [7, ...Array(23).fill(8), 10],
  host: { sampled_at: 86400, cpu: [[86400, 24]] },
  api: { latency: 42, requests: 154, errors: 0, coverage: 2880 },
}

it.each([
  ['paused', { activity_enabled: false, unique: null, recent: null, activity: [], last_hour: [] }],
  ['legacy', { unique: 9, recent: 4, activity: [1, 4], last_hour: [2, 4] }],
  ['absent', {}],
])('keeps registrations and server metrics without displaying %s activity', async (_, extra) => {
  request.mockResolvedValueOnce({ ...snapshot, ...extra })
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const words = monitorWords('ru')
  const panel = mount(AdminMonitoring, { global: {
    plugins: [pinia],
    stubs: {
      IonIcon: true,
      MetricChart: { props: ['series'], template: '<div class="chart" :data-values="JSON.stringify(series[0].values)" />' },
    },
  } })
  await flushPromises()
  expect(request).toHaveBeenCalledWith('/api/v1/admin/monitoring?span=24h', expect.objectContaining({ cache: 'no-store' }))
  expect(panel.findAll('.kpi .k-label').map(label => label.text())).toEqual([words.total, words.latency])
  expect(panel.findAll('.kpi .k-value b').map(value => value.text())).toEqual(['10', '42 ' + words.ms])
  expect(panel.get('.kpi').text()).toContain('+3 ' + words.new)
  expect(panel.get('.kpi .chart').attributes('data-values')).toBe(JSON.stringify(snapshot.registrations))
  expect(panel.findAll('section h2').map(title => title.text())).toEqual([words.load, words.host, words.services])
  expect(panel.get('.resources').text()).toContain('24 %')
  expect(panel.get('.services').text()).toContain('154')
  expect(panel.find('.metrics > p').exists()).toBe(false)
})
