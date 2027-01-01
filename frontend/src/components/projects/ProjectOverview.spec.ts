import { createPinia } from 'pinia'
import { mount, enableAutoUnmount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
import { projectFixture } from '@/test/fixtures'
import ProjectOverview from './ProjectOverview.vue'

enableAutoUnmount(afterEach)

function overview(stages = false) {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const project = projectFixture({ goal: 144168, total: 127789, infinite: false, unit: 'symbols',
    stages: stages ? [projectFixture({ id: 's1', name: 'Глава' })] : [] })
  return mount(ProjectOverview, {
    props: { project, detailEntity: project, phone: true, cloud: true, isSharedProject: false },
    slots: { default: '<nav class="project-actions"><button>Изменить</button></nav>' },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
}

it.each(['2027-01-02T00:15:00Z', '2027-01-01T23:45:00Z', '2027-01-02T00:15:00+12:00'])(
  'shows the local completion date of %s alongside the project deadline', async completed_at => {
    const view = overview()
    const project = projectFixture({ status: 'завершен', completed_at })
    await view.setProps({ project, detailEntity: project, phone: false, cloud: false })
    const dates = view.get('.fact-dates')
    expect(dates.findAll('span').map(label => label.text())).toEqual(['Срок', 'Дата завершения'])
    const localDate = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric' })
    expect(dates.findAll('strong').map(value => value.text())).toEqual([
      localDate.format(new Date(2027, 3, 30)), localDate.format(new Date(completed_at)),
    ])
  },
)

it.each(['2027-01-02', '2027-01-02T00:15:00', '2027-01-02 23:45:00'])(
  'uses the stage calendar date %s unchanged when there is no deadline or time zone', async completed_at => {
    const view = overview()
    const stage = projectFixture({ id: 's1', deadline: null, status: 'завершен', completed_at })
    const project = projectFixture({ stages: [stage], status: 'завершен', completed_at: '2027-03-15' })
    await view.setProps({ project, detailEntity: stage })
    const dates = view.get('.fact-dates')
    expect(dates.findAll('span').map(label => label.text())).toEqual(['Дата завершения'])
    expect(dates.get('strong').text()).toBe(useLocaleStore().formatDate('2027-01-02'))
    expect(dates.text()).not.toContain('Без срока')
  },
)

it('omits missing, invalid and stale completion dates while preserving the deadline fallback', async () => {
  const view = overview()
  for (const completed_at of [null, ' ', 'invalid', '2027-02-29', '2027-09-10garbage', '2027-01-01T24:15:00Z']) {
    await view.setProps({ detailEntity: projectFixture({ deadline: null, status: 'завершен', completed_at }) })
    expect(view.get('.fact-dates').text()).toContain('Без срока')
    expect(view.get('.fact-dates').text()).not.toContain('Дата завершения')
  }
  await view.setProps({ detailEntity: projectFixture({ status: 'активен', completed_at: '2027-01-02' }) })
  expect(view.get('.fact-dates').text()).not.toContain('Дата завершения')
})

it('keeps all visible facts in one group, including daily activity and the streak', async () => {
  const view = overview()
  const project = projectFixture({ streak_status: 'Go', activity_today: 10 })
  await view.setProps({ project, detailEntity: project, displayedStreakEntity: project, activityThreshold: 5 })
  expect(view.findAll('.detail-facts > *')).toHaveLength(5)
  expect(view.get('.detail-facts > .activity-today').text()).toContain('10 / 5')
  expect(view.get('.detail-facts > .detail-streak').text()).toContain('Стрик проекта')
  await view.setProps({ displayedStreakEntity: null, detailEntity: { ...project, today_goal: null } })
  expect(view.findAll('.detail-facts > *')).toHaveLength(2)
})

it('keeps the shortcuts in order and moves management into a sheet only on phones', async () => {
  const view = overview()
  expect(view.findAll('.phone-actions button').map(b => b.text())).toEqual(['Текст','Заметки','Карты','Ещё'])
  expect(view.get('.progress-hero small').text().replace(/\D/g, '')).toContain('16379')
  expect(view.find('.progress-ring').exists()).toBe(false)
  for (const key of ['texts', 'notes', 'maps']) await view.get(`[data-panel="${key}"]`).trigger('click')
  expect(view.emitted('open')).toEqual([['texts', undefined], ['notes', undefined], ['maps', undefined]])
  const dialog = view.get('dialog').element as HTMLDialogElement
  dialog.showModal = vi.fn()
  dialog.close = vi.fn()
  await view.get('.phone-actions button:last-child').trigger('click')
  expect(dialog.showModal).toHaveBeenCalledOnce()
  await view.get('dialog .project-actions button').trigger('click')
  expect(dialog.close).toHaveBeenCalledOnce()
  await view.setProps({ phone: false })
  expect(view.find('dialog').exists()).toBe(false)
  expect(view.find('.progress-ring').exists()).toBe(true)
  expect(view.find('.project-actions').exists()).toBe(true)
})

it('opens project notes and maps directly but still asks for the stage of a text', async () => {
  const view = overview(true)
  await view.setProps({ unknownTotal: true, textDisabled: true })
  expect(view.find('.meter').exists()).toBe(false)
  expect(view.get('[data-panel="texts"]').attributes('disabled')).toBeDefined()
  const dialog = view.get('dialog').element as HTMLDialogElement
  dialog.showModal = vi.fn()
  dialog.close = vi.fn()
  await view.get('[data-panel="notes"]').trigger('click')
  await view.get('[data-panel="maps"]').trigger('click')
  expect(view.emitted('open')).toEqual([['notes', undefined], ['maps', undefined]])
  expect(dialog.showModal).not.toHaveBeenCalled()
  await view.setProps({ textDisabled: false })
  await view.get('[data-panel="texts"]').trigger('click')
  expect(dialog.showModal).toHaveBeenCalledOnce()
  await view.get('.sheet-body > button').trigger('click')
  expect(view.emitted('open')?.at(-1)).toEqual(['texts', 's1'])
})
