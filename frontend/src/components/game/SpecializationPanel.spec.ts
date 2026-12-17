import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { gameStateFixture } from '@/test/gameFixtures'
import GameDetailDialog from './GameDetailDialog.vue'
import SpecializationPanel from './SpecializationPanel.vue'

afterEach(() => vi.useRealTimers())

function setup(pending = false) {
  vi.useFakeTimers()
  const item = {
    key:'ritualist', name:'Ритуалист', description:'', selected:true,
    mastery_experience:0, mastery_rank:0, passive_bonus:0,
    ability:{name:'Сила ритуала',description:'',cooldown_hours:24,remaining_seconds:7200,pending},
  }
  return mount(SpecializationPanel, {
    props:{
      busy:false, level:4,
      specializations:{
        ...gameStateFixture().specializations, unlocks_at_level:3,
        receivedAtMs:Date.now()-1000, change_days_remaining:1, change_seconds_remaining:3,
        items:[item,{...item,key:'editor',selected:false}],
      },
    },
    global:{plugins:[createPinia()]},
  })
}

it('counts from the received state across tab switches and rounds minutes without showing 60', async () => {
  const panel = setup()
  const ability = panel.get('.active-ability button')
  const change = panel.get('article:not(.feature-card--selected) button')
  expect(ability.text()).toContain('2 ч 0 мин')
  expect(change.attributes('disabled')).toBeDefined()
  await vi.advanceTimersByTimeAsync(2000)
  expect(change.attributes('disabled')).toBeUndefined()
  expect(ability.attributes('disabled')).toBeDefined()
  vi.setSystemTime(Date.now()+7196000)
  await vi.advanceTimersByTimeAsync(1000)
  expect(ability.attributes('disabled')).toBeUndefined()
  await ability.trigger('click')
  expect(panel.emitted('activate')).toHaveLength(1)
  panel.unmount()
})

it('preserves pending effects after cooldown and resets the timer on a new snapshot', async () => {
  const panel = setup(true)
  vi.setSystemTime(Date.now()+86400000)
  await vi.advanceTimersByTimeAsync(1000)
  expect(panel.get('.active-ability button').attributes('disabled')).toBeDefined()
  await panel.setProps({specializations:{...panel.props().specializations, receivedAtMs:Date.now()}})
  expect(panel.get('.notice').text()).toContain('1')
  panel.unmount()
})

it('keeps details available before unlock and gates selection on level, cooldown and write access', async () => {
  const panel = setup()
  await panel.setProps({ level: 2 })
  await panel.findAll('.growth-preview')[1]!.trigger('click')
  const dialog = panel.getComponent(GameDetailDialog)
  expect(dialog.props('icon')).toBe('spec-4')
  expect(dialog.get('.specialization-select').attributes('disabled')).toBeDefined()
  expect(dialog.text()).toContain('Специализации откроются на уровне 3.')
  await panel.setProps({ level: 3 })
  expect(dialog.get('.specialization-select').attributes('disabled')).toBeDefined()
  await panel.setProps({ busy: true })
  await vi.advanceTimersByTimeAsync(2000)
  expect(dialog.get('.specialization-select').attributes('disabled')).toBeDefined()
  expect(panel.emitted('select')).toBeUndefined()
  await panel.setProps({ busy: false })
  await dialog.get('.specialization-select').trigger('click')
  expect(panel.emitted('select')).toEqual([['editor']])
  expect(panel.findComponent(GameDetailDialog).exists()).toBe(false)
  panel.unmount()
})
