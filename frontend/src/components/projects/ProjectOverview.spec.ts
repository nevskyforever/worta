import { createPinia } from 'pinia'
import { mount, enableAutoUnmount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { projectFixture } from '@/test/fixtures'
import ProjectOverview from './ProjectOverview.vue'

enableAutoUnmount(afterEach)

function overview(stages = false) {
  const project = projectFixture({ goal: 144168, total: 127789, infinite: false, unit: 'symbols',
    stages: stages ? [projectFixture({ id: 's1', name: 'Глава' })] : [] })
  return mount(ProjectOverview, {
    props: { project, detailEntity: project, phone: true, cloud: true, isSharedProject: false },
    slots: { default: '<nav class="project-actions"><button>Изменить</button></nav>' },
    global: { plugins: [createPinia()], stubs: { IonIcon: true } },
  })
}

it('keeps the shortcuts in order and moves management into a sheet only on phones', async () => {
  const view = overview()
  expect(view.findAll('.phone-actions button').map(b => b.text())).toEqual(['Текст','Заметки','Карта','Ещё'])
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

it('asks for a stage before opening a map and hides unknown progress', async () => {
  const view = overview(true)
  await view.setProps({ unknownTotal: true, textDisabled: true })
  expect(view.find('.meter').exists()).toBe(false)
  expect(view.get('[data-panel="texts"]').attributes('disabled')).toBeDefined()
  const dialog = view.get('dialog').element as HTMLDialogElement
  dialog.showModal = vi.fn()
  dialog.close = vi.fn()
  await view.get('[data-panel="maps"]').trigger('click')
  expect(view.emitted('open')).toBeUndefined()
  await view.get('.sheet-body > button').trigger('click')
  expect(view.emitted('open')).toEqual([['maps', 's1']])
})
