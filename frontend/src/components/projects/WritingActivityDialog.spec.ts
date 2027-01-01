import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { symbolMicros, writingActivity } from '@/core/statistics/writingActivity'
import { useLocaleStore } from '@/stores/locale'
import WorkspaceSummaries from './WorkspaceSummaries.vue'

const today = '2027-01-03'
const history = writingActivity([
  { id: 'one', name: 'Рассказ', progress_entries: [], stages: [
    { id: 'draft', name: 'Черновик', progress_entries: [
      { writing_day: '2026-12-28', delta: 10, edited_symbols: 15 },
      { writing_day: today, delta: -20 },
      { writing_day: today, delta: 0, edited_symbols: 8 },
    ] },
  ] },
  { id: 'two', name: 'Сценарий', stages: [], progress_entries: [{ writing_day: '2026-12-05', delta: 100 }] },
], today, entry => symbolMicros(entry.delta))

it.each([false, true])('opens recent activity, selects dates and compares the week and month on phone=%s', async phone => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const view = mount(WorkspaceSummaries, {
    props: { phone, symbols: 0, activity: history }, attachTo: document.body,
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  try {
    const trigger = view.get('button.workspace-summary--today[aria-haspopup="dialog"]')
    await trigger.trigger('click')
    expect(trigger.attributes('aria-expanded')).toBe('true')
    expect(view.get('dialog[open]').attributes('aria-label')).toBe('Писательская активность')
    expect(view.get('svg[role=img]').attributes('aria-label')).toBe('Активность по дням')
    expect(view.get('polyline').attributes('points')!.split(' ')).toHaveLength(7)
    expect(view.get('[role=slider]').attributes('aria-valuenow')).toBe('7')
    expect(view.findAll('.totals dd').map(item => item.text())).toEqual(['43', '-10', '2 / 7'])
    expect(view.findAll('.legend dd').map(item => item.text())).toEqual(['0', '8', '20'])
    expect(view.get('.stages').text()).toContain('Черновик')
    expect(view.get('.projects').text()).not.toContain('Сценарий')
    await view.get('[role=slider]').trigger('click')
    expect(view.findAll('.legend dd').map(item => item.text())).toEqual(['10', '5', '0'])
    await view.get('[aria-label="Проекты и этапы"] button:last-child').trigger('click')
    expect(view.get('.stages').text()).toContain('15 символов')
    await view.get('[role=slider]').trigger('keydown', { key: 'ArrowRight' })
    expect(view.get('.empty-note').text()).toContain('В этот день нет записей.')
    await view.get('[role=slider]').trigger('keydown', { key: 'End' })
    expect(view.get('.stages').text()).toContain('28 символов')
    expect(view.get('[aria-label="Следующий день"]').attributes('disabled')).toBeDefined()
    await view.get('[aria-label="Предыдущий день"]').trigger('click')
    expect(view.get('.empty-note').text()).toContain('В этот день нет записей.')
    await view.get('[aria-label="Следующий день"]').trigger('click')
    expect(view.get('.stages').text()).toContain('28 символов')
    await view.get('[aria-label="Период"] button:last-child').trigger('click')
    expect(view.get('polyline').attributes('points')!.split(' ')).toHaveLength(30)
    expect(view.get('[role=slider]').attributes('aria-valuemax')).toBe('30')
    expect(view.findAll('.totals dd').map(item => item.text())).toEqual(['143', '+90', '3 / 30'])
    await view.get('[aria-label="Проекты и этапы"] button:first-child').trigger('click')
    expect(view.get('.projects').text()).toContain('Сценарий')
    await view.get('dialog').trigger('cancel')
    expect(trigger.attributes('aria-expanded')).toBe('false')
    expect(view.find('dialog').exists()).toBe(false)
  } finally { view.unmount() }
})

it('distinguishes unavailable data from an empty history and reacts to a refresh', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const view = mount(WorkspaceSummaries, {
    props: { symbols: 0 }, global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  await view.get('.workspace-summary--today').trigger('click')
  expect(view.get('dialog [role=status]').text()).toBe('Подробная статистика недоступна.')
  await view.setProps({ activity: writingActivity([], today, () => 0n) })
  expect(view.get('.empty-note').text()).toBe('Пока нет записей за этот период.')
  expect(view.get('polyline').attributes('points')!.split(' ').map(point => point.split(',')[1]))
    .toEqual(Array(7).fill('100'))
  await view.setProps({ activity: history })
  expect(view.get('.projects').text()).toContain('Рассказ')
  await view.setProps({ symbols: undefined })
  await view.setProps({ symbols: 0 })
  expect(view.find('dialog').exists()).toBe(false)
  view.unmount()
})
