import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import type { Statistics } from '@/types/api'
import { projectFixture } from '@/test/fixtures'

import StatisticsWorkspace from './StatisticsWorkspace.vue'

const statistics: Statistics = {
  entity_id: 'project-1',
  unit: 'symbols',
  metrics: {
    entries_count: 2,
    total: 3_500,
    average_symbols_per_active_day: 1_750,
    average_symbols_per_entry: 1_750,
    average_entries_per_active_day: 1,
    freezes_used: 0,
    best_day: { date: '2026-08-15', symbols: 2_000, value: 2_000 },
    best_weekday: { weekday: 5, symbols: 2_000 },
    current_streak: 2,
    max_streak: 2,
    days_since_start: 10,
    active_days: 2,
    active_days_percent: 20,
  },
  timeline: [
    { date: '2026-08-14', value: 1_500, symbols: 1_500 },
    { date: '2026-08-15', value: 2_000, symbols: 2_000 },
  ],
}

describe('StatisticsWorkspace', () => {
  function render(data: Statistics = statistics) {
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    return mount(StatisticsWorkspace, {
      props: { statistics: data },
      global: { plugins: [pinia], stubs: { IonSpinner: true, IonIcon: true } },
    })
  }

  it('shows all metrics once, keeps four in the overview and groups the rest by topic', async () => {
    const wrapper = render()
    const keys = wrapper.findAll('[data-metric]').map(row => row.attributes('data-metric'))
    expect(keys.sort()).toEqual(Object.keys(statistics.metrics).sort())
    expect(wrapper.findAll('.overview dd')).toHaveLength(4)
    expect(wrapper.get('[data-metric=total] dd').text().replace(/\D/g, '')).toBe('3500')
    expect(wrapper.get('[data-metric=best_day] small').text().replace(/\D/g, '')).toBe('2000')
    expect(wrapper.findAll('.metric-group h3').map(el => el.text())).toEqual(['Темп работы', 'Регулярность', 'Рекорды'])
    expect(wrapper.find('table').exists()).toBe(false)
    const history = wrapper.get('details')
    expect(history.attributes('open')).toBeUndefined()
    expect(wrapper.find('.timeline-list').exists()).toBe(false)
    history.element.open = true
    await history.trigger('toggle')
    expect(wrapper.findAll('.timeline-row')).toHaveLength(2)
    expect(wrapper.get('svg[role="img"]').attributes('aria-label')).toContain('График роста')
    expect(wrapper.get('.date-picker time').attributes('datetime')).toBe('2026-08-15')
    expect(wrapper.get('.readout strong').text().replace(/\s/g, '')).toContain('3500символов')
    await wrapper.get('.modes button:last-child').trigger('click')
    expect(wrapper.get('svg').attributes('aria-label')).toBe('Прогресс по дням')
    expect(wrapper.get('.readout strong').text().replace(/\s/g, '')).toContain('+2000символов')
  })

  it('keeps the selected date across modes and resets it on changing the statistics owner', async () => {
    const wrapper = render({ ...statistics, unit: 'A4', metrics: { ...statistics.metrics, total: 4 },
      timeline: [
        { date: '2026-08-12', value: 1, symbols: 1800 },
        { date: '2026-08-14', value: 0, symbols: -1 },
        { date: '2026-08-15', value: 1, symbols: 900 },
      ],
    })
    await wrapper.get('[aria-label="Предыдущий день"]').trigger('click')
    expect(wrapper.get('.readout strong').text()).toContain('3,5')
    await wrapper.get('.modes button:last-child').trigger('click')
    expect(wrapper.get('.date-picker time').attributes('datetime')).toBe('2026-08-14')
    expect(wrapper.get('.readout strong').text()).toContain('-1 символ')
    await wrapper.get('[role=slider]').trigger('keydown', { key: 'ArrowLeft' })
    expect(wrapper.get('.date-picker time').attributes('datetime')).toBe('2026-08-13')
    expect(wrapper.get('.readout strong').text()).toContain('0 символов')
    const history = wrapper.get('details')
    history.element.open = true
    await history.trigger('toggle')
    expect(wrapper.findAll('.timeline-row')).toHaveLength(3)
    expect(wrapper.get('.timeline-row .decrease').text()).toContain('-1 символ')
    await wrapper.setProps({ statistics: { ...statistics, entity_id: 'stage' } })
    expect(wrapper.get('.date-picker time').attributes('datetime')).toBe('2026-08-15')
    expect(wrapper.find('.timeline-list').exists()).toBe(false)
  })

  it('handles a single day, empty history, unverified streaks, loading and retry', async () => {
    const wrapper = render({ ...statistics, timeline: statistics.timeline.slice(1) })
    expect(wrapper.find('.plot .dot.selected').exists()).toBe(true)
    expect(wrapper.find('.plot polyline').exists()).toBe(false)
    expect(wrapper.findAll('.date-picker button').every(button => button.attributes('disabled') !== undefined)).toBe(true)
    const metrics = { ...statistics.metrics, best_day: null, best_weekday: null, total: 0, entries_count: 0, active_days: 0 }
    const pure = { ...metrics, current_streak: undefined, max_streak: undefined, freezes_used: undefined }
    await wrapper.setProps({ statistics: { ...statistics, metrics: pure, timeline: [] } })
    expect(wrapper.find('.timeline-layout').exists()).toBe(false)
    expect(wrapper.get('.statistics-empty').text()).toContain('первую запись')
    for (const key of ['current_streak', 'max_streak', 'freezes_used', 'best_day', 'best_weekday']) {
      expect(wrapper.get('[data-metric=' + key + '] dd').text()).toBe('—')
    }
    await wrapper.setProps({ loading: true })
    expect(wrapper.get('[role=status]').text()).toContain('Обновляем')
    await wrapper.setProps({ loading: false, error: 'Ошибка' })
    expect(wrapper.get('[role=alert]').text()).toBe('Ошибка')
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('retry')).toHaveLength(1)
  })

  it('offers aggregate project statistics separately from stage statistics', async () => {
    const stage = projectFixture({ id: 'stage-1', name: 'Черновик' })
    const wrapper = mount(StatisticsWorkspace, {
      props: {
        statistics,
        project: projectFixture({ stages_enabled: true, stages: [stage] }),
        entityId: stage.id,
      },
      global: { plugins: [createPinia()], stubs: { IonSpinner: true } },
    })

    const select = wrapper.get('#statistics-entity')
    expect(select.findAll('option').map((option) => option.text())).toEqual([
      'Весь проект', 'Черновик',
    ])
    await select.setValue('')
    expect(wrapper.emitted('update:entityId')?.[0]).toEqual([''])
  })
})
