import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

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
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('record')).toBeUndefined()
    await wrapper.get('#progress-entity').setValue(manual.id)
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([manual.id])
    await wrapper.setProps({ modelValue:manual.id, readOnly:false })
    expect(wrapper.get('#progress-new-total').attributes('disabled')).toBeUndefined()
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

  it('does not offer a duplicate text entry in the project workspace', () => {
    const project = projectFixture({ work_method: 'app', total: 12 })
    const wrapper = mount(ProgressWorkspace, {
      props: { project, busy: false, textSymbols: { [project.id]: 12 } },
      global: { plugins: [createPinia()], stubs: ionicStubs },
    })

    expect(wrapper.find('button:not([type="submit"])').exists()).toBe(false)
    expect(wrapper.get('.progress-entry-form').text()).toContain('уже записан')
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
