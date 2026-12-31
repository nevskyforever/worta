import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
import type { GlobalStreakLoader, GlobalStreakSummary } from '@/types/api'
import GameArt from '../game/GameArt.vue'
import WorkspaceSummaries from './WorkspaceSummaries.vue'

it('shows only available phone summaries and distinguishes zero from missing data', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const view = mount(WorkspaceSummaries, {
    props: { phone: true, symbols: 0, globalStreak: { enabled: true, status: 'Go', length: 12, max_length: 15 } },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  expect(view.get('.workspace-summary--today strong').text()).toBe('0 символов')
  expect(view.get('.workspace-summary--streak strong').text()).toBe('12 дней')
  expect(view.getComponent(GameArt).props('icon')).toBe('streak-rocket')
  await view.setProps({ symbols: undefined })
  expect(view.find('.workspace-summary--today').exists()).toBe(false)
  expect(view.find('.workspace-summary--streak').exists()).toBe(true)
  await view.setProps({ globalStreak: null })
  expect(view.find('.workspace-summaries').exists()).toBe(false)
  view.unmount()
})

it.each([false, true])('removes the Off streak section and its empty container on phone=%s', async (phone) => {
  const globalStreak = { enabled: true, status: 'Off', length: 0, max_length: 0 }
  const view = mount(WorkspaceSummaries, {
    props: { phone, globalStreak },
    global: { plugins: [createPinia()], stubs: { IonIcon: true } },
  })
  expect(view.find('.workspace-summaries').exists()).toBe(false)
  await view.setProps({ symbols: 0 })
  expect(view.find('.workspace-summary--today').exists()).toBe(true)
  expect(view.find('.workspace-summary--streak').exists()).toBe(false)
  await view.setProps({ globalStreak: { ...globalStreak, status: 'No' } })
  expect(view.getComponent(GameArt).props('icon')).toBe('streak-moon')
  await view.setProps({ globalStreak: { ...globalStreak, enabled: false, status: 'No' } })
  expect(view.find('.workspace-summary--streak').exists()).toBe(false)
  view.unmount()
})

it.each([false, true])('opens streak statistics and updates the forecast in place on phone=%s', async phone => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const start = { enabled: true, status: 'No', length: 0, max_length: 149, history: [],
    forecast: { kind: 'start' as const, length: 1, coins: 62.5, experience: 0 } }
  const view = mount(WorkspaceSummaries, {
    props: { phone, globalStreak: start },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  expect(view.find('dialog').exists()).toBe(false)
  expect(view.get('.streak-title').find('ion-icon, ion-icon-stub').exists()).toBe(false)
  await view.get('button.workspace-summary--streak[aria-haspopup="dialog"]').trigger('click')
  expect(view.get('dialog[open]').attributes('aria-label')).toBe('Глобальный стрик')
  expect(view.get('.series').text()).toContain('ещё не начат')
  expect(view.get('.best').text()).toContain('149 дней')
  expect(view.find('.growth').exists()).toBe(false)
  expect(view.get('.forecast').text()).toContain('Бонус за старт сегодня')
  expect(view.get('.rewards').text()).toContain('+62,5')
  expect(view.get('.rewards').text().replace(/\s/g, '')).toContain('Опыт+0')
  expect(view.find('.rewards tbody').exists()).toBe(false)
  await view.setProps({ globalStreak: { ...start, forecast: {
    ...start.forecast, pending: true, coins: 697.5, payout: { coins: 1197.5, experience: 0 },
    effects: [{ name: 'Доходность', coins: 50, experience: 0 }, { name: 'Штраф', coins: -2.5, experience: 0 }],
  } } })
  expect(view.get('.rewards thead').text().replace(/\s/g, '')).toBe('ИтогоМонеты+697,5Опыт+0')
  expect(view.get('.forecast').text().replace(/\s/g, '')).not.toContain('1197,5')
  expect(view.get('.base').text()).toContain('650')
  expect(view.findAll('.effect').map(row => row.text())).toEqual(['Доходность+50—', 'Штраф−2,5—'])
  expect(view.get('.forecast').text()).toContain('Предварительный расчёт')

  const history = Array.from({ length: 15 }, (_, i) => ({
    day: '2026-12-' + (i + 11), frozen: i === 1,
  }))
  const active = { ...start, status: 'Active', length: 15, history,
    forecast: { kind: 'extend' as const, length: 16, coins: 160, experience: 16000 } }
  await view.setProps({ globalStreak: active })
  expect(view.get('.forecast').text()).toContain('Бонус за продление сегодня')
  expect(view.get('.forecast').text()).not.toContain('Предварительный расчёт')
  expect(view.get('.rewards').text().replace(/\s/g, '')).toContain('Опыт+16000')
  const bars = view.findAll('.bar')
  expect(bars).toHaveLength(14)
  expect(view.get('.selection').text()).toContain('15 дней')
  expect(bars[0]!.attributes('aria-label')).toContain('12 дек.')
  await bars[0]!.trigger('click')
  expect(view.get('.selection').text()).toContain('2 дня · Заморозка')
  expect(view.get('.bar.frozen').attributes('aria-pressed')).toBe('true')
  await bars[1]!.trigger('focus')
  expect(view.get('.selection').text()).toContain('3 дня · Цель выполнена')
  await view.get('[aria-label="Предыдущие дни"]').trigger('click')
  expect(view.findAll('.bar')).toHaveLength(1)
  expect(view.get('.selection').text()).toContain('1 день · Цель выполнена')
  await view.get('[aria-label="Следующие дни"]').trigger('click')
  expect(view.findAll('.bar')).toHaveLength(14)
  await view.setProps({ globalStreak: { ...active, status: 'Go', forecast: null } })
  expect(view.find('.forecast').exists()).toBe(false)
  expect(view.get('.series').text()).toContain('продлён сегодня')
  await view.get('dialog').trigger('cancel')
  expect(view.find('dialog').exists()).toBe(false)

  await view.get('.workspace-summary--streak').trigger('click')
  await view.get('button[aria-label="Закрыть"]').trigger('click')
  expect(view.find('dialog').exists()).toBe(false)
  await view.get('.workspace-summary--streak').trigger('click')
  await view.setProps({ globalStreak: null })
  await view.setProps({ globalStreak: start })
  expect(view.find('dialog').exists()).toBe(false)
  view.unmount()
})

it('uses a fresh snapshot on each opening and never shows an old reward when loading fails', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const globalStreak: GlobalStreakSummary = {
    enabled: true, status: 'Active', length: 1, max_length: 12,
    forecast: { kind: 'extend', length: 2, coins: 999, experience: 999 },
  }
  let resolveFirst!: (value: GlobalStreakSummary) => void
  const loadStreak = vi.fn<GlobalStreakLoader>()
    .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({
      ...globalStreak, forecast: { kind: 'extend', length: 2, coins: 70.2, experience: 7000,
        effects: [{ name: 'Часовое зелье познания', coins: 0, experience: 2000 }],
        payout: { coins: 26, experience: 4000 } },
    })
    .mockResolvedValueOnce({
      ...globalStreak, forecast: { kind: 'extend', length: 2, coins: 57.2, experience: 5000 },
    })
  const view = mount(WorkspaceSummaries, {
    props: { globalStreak, loadStreak },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  expect(loadStreak).not.toHaveBeenCalled()
  const open = () => view.get('.workspace-summary--streak').trigger('click')
  await open()
  expect(view.find('.forecast').exists()).toBe(false)
  await view.get('dialog').trigger('cancel')
  expect(loadStreak.mock.calls[0]![0].aborted).toBe(true)
  await open()
  await flushPromises()
  expect(view.get('dialog [role="alert"]').text()).toContain('Не удалось обновить статистику стрика.')
  expect(view.find('.forecast').exists()).toBe(false)
  await view.get('.retry').trigger('click')
  await flushPromises()
  resolveFirst(globalStreak)
  await flushPromises()
  expect(view.get('.rewards').text()).toContain('+70,2')
  expect(view.get('.effect').text().replace(/\s/g, '')).toContain('—+2000')
  expect(view.get('.base').text().replace(/\s/g, '')).toContain('5000')
  expect(view.get('.forecast').text()).not.toContain('+26')
  expect(view.get('.forecast').text()).toContain('Фактическая награда может отличаться.')
  expect(view.get('dialog').text()).not.toContain('999')
  await view.get('dialog').trigger('cancel')
  await open()
  await flushPromises()
  expect(view.get('.rewards').text()).toContain('+57,2')
  expect(view.find('.effect').exists()).toBe(false)
  expect(view.get('.forecast').text()).not.toContain('Фактическая награда может отличаться.')
  view.unmount()
})
