import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import { projectFixture } from '@/test/fixtures'

import ProgressWorkspace from './ProgressWorkspace.vue'

const ionicStubs = {
  IonIcon: true,
  IonSpinner: true,
}

describe('ProgressWorkspace', () => {
  it('keeps completed manual totals visible without permitting submission', async () => {
    for (const readOnly of [false, true]) {
      const wrapper = mount(ProgressWorkspace, {
        props: { project: projectFixture({ status: 'завершен', total: 220 }), busy: false, readOnly },
        global: { plugins: [createPinia()], stubs: ionicStubs },
      })
      expect(wrapper.get('.read-only-note').text()).toContain('только для просмотра')
      expect(wrapper.get<HTMLInputElement>('#progress-new-total').element.disabled).toBe(true)
      expect(wrapper.get('.progress-entry-fields strong').text()).toBe('220')
      await wrapper.get('form').trigger('submit')
      expect(wrapper.emitted('record')).toBeUndefined()
      wrapper.unmount()
    }
  })

  it('sends a new authoritative total for the selected stage', async () => {
    const stage = projectFixture({ id: 'stage-1', name: 'Глава 1', total: 1_000 })
    const wrapper = mount(ProgressWorkspace, {
      props: {
        project: projectFixture({ stages_enabled: true, stages: [stage] }),
        modelValue: stage.id,
        busy: false,
      },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })

    await wrapper.get('#progress-new-total').setValue('1750')
    await wrapper.get('form').trigger('submit')

    expect(wrapper.emitted('record')?.[0]?.[0]).toEqual({
      new_total: 1_750,
      stage_id: 'stage-1',
    })
    expect(wrapper.get('.progress-entry-form h3').text()).toContain('Новая запись')
    expect(wrapper.get('.progress-entry-form #progress-entity').element.tagName).toBe('SELECT')
  })

  it('announces unchanged totals instead of calling the API boundary', async () => {
    const project = projectFixture({ total: 1_000 })
    const wrapper = mount(ProgressWorkspace, {
      props: { project, busy: false },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })

    await wrapper.get('form').trigger('submit')

    expect(wrapper.emitted('record')).toBeUndefined()
    expect(wrapper.get('[role="alert"]').text()).toContain('отличающееся от текущего')
  })

  it('lets readers switch away from a completed text stage without making it writable', async () => {
    const text = projectFixture({ id:'draft', work_method:'app', status:'завершен' })
    const manual = projectFixture({ id:'outline', work_method:'manual' })
    const wrapper = mount(ProgressWorkspace, {
      props: {
        project:projectFixture({ stages_enabled:true, stages:[text, manual] }),
        modelValue:text.id, busy:false, readOnly:true,
      },
      global:{ plugins:[createPinia()], stubs:ionicStubs },
    })
    expect(wrapper.find('#progress-new-total').exists()).toBe(false)
    expect(wrapper.get('#progress-entity').attributes('disabled')).toBeUndefined()
    expect(wrapper.findAll('.read-only-note')).toHaveLength(1)
    expect(wrapper.get('.read-only-note').text()).toContain('только для просмотра')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('record')).toBeUndefined()
    await wrapper.get('#progress-entity').setValue(manual.id)
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([manual.id])
    await wrapper.setProps({ modelValue:manual.id, readOnly:false })
    expect(wrapper.get('#progress-new-total').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('.read-only-note').exists()).toBe(false)
    await wrapper.setProps({ fixedStageId:text.id })
    expect(wrapper.find('#progress-entity').exists()).toBe(false)
    wrapper.unmount()
  })

  it('hides manual input for a synchronized stage', () => {
    const stage = projectFixture({ id: 'stage-1', name: 'Глава 1', total: 1_000, work_method: 'sync' })
    const wrapper = mount(ProgressWorkspace, {
      props: {
        project: projectFixture({ stages_enabled: true, stages: [stage] }),
        modelValue: stage.id,
        busy: false,
        syncs: [{
          project_id: 'f184de493a344752898ea43f2988dddb',
          stage_id: stage.id,
          configured: true,
          type: 'word',
          path: null,
          item_id: null,
          last_synced_at: null,
          desktop_only: true,
        }],
      },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })

    expect(wrapper.find('#progress-new-total').exists()).toBe(false)
    expect(wrapper.find('button[type="submit"]').exists()).toBe(false)
    expect(wrapper.find('#progress-entity').exists()).toBe(false)
    expect(wrapper.get('.read-only-note').text()).toContain('Включена синхронизация')
  })

  it('shows the document length and a single status, without a second way to record text', async () => {
    const project = projectFixture({ work_method: 'app', total: 12 })
    const wrapper = mount(ProgressWorkspace, {
      props: { project, busy: false, textSymbols: { [project.id]: 12 } },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })

    expect(wrapper.find('button').exists()).toBe(false)
    expect(wrapper.get('.document-summary strong').text()).toBe('12 символов')
    expect(wrapper.findAll('.read-only-note').map(note => note.text())).toEqual(['Объём уже учтён'])
    expect(wrapper.find('.progress-feedback').exists()).toBe(false)

    await wrapper.setProps({ activityThreshold: 5 })
    expect(wrapper.get('.read-only-note').text()).toBe('Записи добавляются в редакторе')
    await wrapper.setProps({ activityThreshold: undefined, textSymbols: { [project.id]: 9 } })
    expect(wrapper.get('.read-only-note').text()).toBe('Записи добавляются в редакторе')
    await wrapper.setProps({ readOnly: true, error: 'Не удалось сохранить изменения.' })
    expect(wrapper.findAll('.read-only-note').map(note => note.text())).toEqual(['Только просмотр'])
    expect(wrapper.get('[role="alert"]').text()).toBe('Не удалось сохранить изменения.')
  })

  it('does not present a missing or empty document as a saved entry', async () => {
    const project = projectFixture({ work_method: 'app', total: 0 })
    const wrapper = mount(ProgressWorkspace, {
      props: { project, busy: false },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })
    expect(wrapper.find('.document-summary').exists()).toBe(false)
    expect(wrapper.get('.read-only-note').text()).toBe('Записи добавляются в редакторе')
    expect(wrapper.get('.empty-history').text()).toContain('пока нет')
    await wrapper.setProps({ textSymbols: { [project.id]: 0 } })
    expect(wrapper.get('.document-summary strong').text()).toBe('0 символов')
    expect(wrapper.get('.read-only-note').text()).toBe('Записи добавляются в редакторе')
  })

  it('compares author sheets at the same precision as the document editor', async () => {
    const stage = projectFixture({ id: 'draft', work_method: 'app', total: 0.12, unit: 'author_list' })
    const wrapper = mount(ProgressWorkspace, {
      props: {
        project: projectFixture({ stages: [stage], stages_enabled: true, unit: stage.unit }),
        fixedStageId: stage.id, busy: false, textSymbols: { draft: 4800 },
      },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })
    expect(wrapper.get('.read-only-note').text()).toBe('Объём уже учтён')
    await wrapper.setProps({ textSymbols: { draft: 4000 } })
    expect(wrapper.get('.read-only-note').text()).toBe('Записи добавляются в редакторе')
  })

  it('keeps individual changes on the same writing day and confirms removal of the selected stage entry', async () => {
    const entry = {
      id: 'addition', new_total: 88, new_total_symbols: 88, added: 88, added_symbols: 88,
      added_progress: 0, created_at: '2026-12-21T01:15:00', writing_day: '2026-12-20',
    }
    const stage = projectFixture({ id: 'draft', total: 87, progress_entries: [
      entry,
      { ...entry, id: 'cut', new_total: 87, new_total_symbols: 87, added: -1, added_symbols: -1 },
      { ...entry, id: 'edit', new_total: 87, new_total_symbols: 87, added: 0, added_symbols: 0, edited_symbols: 34 },
    ] })
    const pinia = createPinia()
    const locale = useLocaleStore(pinia)
    locale.language = 'ru'
    const wrapper = mount(ProgressWorkspace, {
      props: { project: projectFixture({ stages: [stage], stages_enabled: true }), fixedStageId: stage.id, busy: false },
      global: { plugins: [pinia], stubs: ionicStubs },
    })
    const rows = wrapper.findAll('.history-table tbody tr')
    expect(wrapper.get('.history-heading').text()).toBe('История')
    expect(wrapper.text()).not.toContain('Записей: 3')
    expect(rows.map(row => row.get('td').text())).toEqual(Array(3).fill(locale.formatDate(entry.writing_day)))
    expect(rows[0]!.get('.history-edit').text()).toBe('Редактура · 34 символа')
    expect(rows[1]!.get('.negative-value').text()).toBe('-1')
    expect(rows[2]!.get('.positive-value').text()).toBe('+88')
    expect(rows.map(row => row.get('td:nth-child(3)').text())).toEqual(['87', '87', '88'])

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const remove = rows[1]!.get('.history-delete')
    await wrapper.get('form').trigger('submit')
    await remove.trigger('click')
    expect(wrapper.emitted('remove')).toBeUndefined()
    expect(wrapper.get('[role="alert"]').text()).toContain('отличающееся от текущего')
    await remove.trigger('click')
    expect(wrapper.emitted('remove')).toEqual([['cut', 'draft']])
    await wrapper.setProps({ error: 'Ошибка удаления' })
    expect(wrapper.get('[role="alert"]').text()).toBe('Ошибка удаления')
    await wrapper.setProps({ readOnly: true })
    expect(remove.attributes('disabled')).toBeDefined()
    await remove.trigger('click')
    expect(confirm).toHaveBeenCalledTimes(2)
  })
})

it('records manual editing in symbols without changing a stage total or its concurrency guard', async () => {
  const stage = projectFixture({ id: 's', deadline: null, personal_goal: 0, infinite: true, total: 17, progress_heads: ['head'] })
  const wrapper = mount(ProgressWorkspace, {
    props: { project: projectFixture({ deadline: null, personal_goal: 0, stages: [stage] }), modelValue: 's', busy: false },
    global: { plugins: [createPinia()], stubs: ionicStubs },
  })
  expect(wrapper.find('#progress-edited-symbols').exists()).toBe(false)
  await wrapper.setProps({ activityThreshold: 5 })
  await wrapper.get('#progress-edited-symbols').setValue('0')
  await wrapper.get('form.edit-entry').trigger('submit')
  expect(wrapper.emitted('record')).toBeUndefined()
  expect(wrapper.get('[role="alert"]').text()).toContain('целое число')
  await wrapper.get('#progress-edited-symbols').setValue('12')
  await wrapper.get('form.edit-entry').trigger('submit')
  expect(wrapper.emitted('record')).toEqual([[{
    new_total: 17, edited_symbols: 12, stage_id: 's', expected_heads: ['head'],
  }]])
  await wrapper.setProps({ readOnly: true })
  expect(wrapper.find('#progress-edited-symbols').exists()).toBe(false)
  wrapper.unmount()
})
