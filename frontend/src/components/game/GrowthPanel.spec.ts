import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { gameStateFixture } from '@/test/gameFixtures'

import GameDetailDialog from './GameDetailDialog.vue'
import GrowthPanel from './GrowthPanel.vue'

describe('GrowthPanel', () => {
  it('renders the specialization section from migrated definitions', async () => {
    const state = gameStateFixture()
    const wrapper = mount(GrowthPanel, {
      props: {
        inspiration: state.inspiration,
        inspirationPoints: state.profile.inspiration,
        specializations: {
          selected: 'ritualist',
          unlocks_at_level: 3,
          change_cooldown_days: 14,
          change_days_remaining: 0,
          mastery_thresholds: [0, 3, 8, 15, 25],
          items: [
            {
              key: 'ritualist',
              name: 'Ритуалист',
              description: 'Даёт +25% к награде за успешную писательскую сессию.',
              selected: true,
              mastery_experience: 8,
              mastery_rank: 2,
              passive_bonus: 0.3,
              ability: {
                name: 'Сила ритуала',
                description: 'Даёт +30% к следующей успешной сессии.',
                cooldown_hours: 24,
                remaining_seconds: 0,
                pending: false,
              },
            },
          ],
        },
        skills: state.skills,
        quests: state.quests,
        level: 40,
        busy: false,
      },
      global: { plugins: [createPinia()] },
    })

    await wrapper.find('button[role="tab"]:nth-child(2)').trigger('click')
    expect(wrapper.text()).toContain('Ритуалист')
    expect(wrapper.text()).toContain('Даёт +25% к награде за успешную писательскую сессию.')
    expect(wrapper.text()).toContain('Сила ритуала')
    await wrapper.get('.growth-preview').trigger('click')
    const dialog = wrapper.getComponent(GameDetailDialog)
    expect(dialog.props('icon')).toBe('spec-1')
    expect(dialog.get('progress').attributes('max')).toBe('15')
    expect(dialog.text()).toContain('+30%')
    await dialog.get('.nf-button').trigger('click')
    expect(wrapper.emitted('activateSpecialization')).toHaveLength(1)
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    wrapper.unmount()
  })

  it('previews skill bonuses, defers writes to the parent and observes new point and read-only state', async () => {
    const { skills, inspiration, specializations, quests } = gameStateFixture()
    skills.items = [{ key: 'endurance', name: 'Выносливость', points: 2, target: 'health_recovery', bonus: 0.5 }]
    const wrapper = mount(GrowthPanel, {
      props: { inspiration, specializations, quests, inspirationPoints: 0, skills, level: 4, busy: true },
      global: { plugins: [createPinia()] },
    })
    await wrapper.get('#growth-tab-skills').trigger('click')
    expect(wrapper.get('.skill-plus').attributes('disabled')).toBeDefined()
    await wrapper.get('.growth-preview').trigger('click')
    const dialog = wrapper.getComponent(GameDetailDialog)
    expect(dialog.props('icon')).toBe('skill-2')
    expect(dialog.text()).toContain('Восстановление здоровья')
    expect(dialog.text()).toContain('+50%')
    expect(dialog.text()).toContain('+75%')
    expect(dialog.get('.skill-invest').attributes('disabled')).toBeDefined()
    await wrapper.setProps({ busy: false, skills: { ...skills, available_points: 0 } })
    expect(dialog.get('.skill-invest').attributes('disabled')).toBeDefined()
    expect(dialog.text()).not.toContain('После улучшения')
    expect(wrapper.emitted('increaseSkill')).toBeUndefined()
    await wrapper.setProps({ skills })
    await dialog.get('.skill-invest').trigger('click')
    expect(wrapper.emitted('increaseSkill')).toEqual([['endurance']])
    expect(wrapper.get('.skill-level').text()).toBe('2')
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    await wrapper.get('.skill-plus').trigger('click')
    expect(wrapper.emitted('increaseSkill')).toEqual([['endurance'], ['endurance']])
    wrapper.unmount()
  })
})
