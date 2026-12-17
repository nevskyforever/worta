import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import type { ManuscriptsState } from '@/types/game'
import CabinetPanel from './CabinetPanel.vue'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'

function setup() {
  const manuscripts: ManuscriptsState = {
    journeys: [],
    milestones: [],
    cabinet: {
      relics: [
        { key: 'ink_candle', unlocked: true, name: 'Чернильная свеча', description: 'Первая работа.', condition: '10%', progress: 1, required: 1, effect_type: 'writing', bonus: 0.01, effect_description: '+1%' },
        { key: 'plot_map', unlocked: false, name: null, description: null, condition: 'Достигните рубежа 50% в одном тексте.', progress: 0, required: 1, effect_type: null, bonus: null, effect_description: null },
      ],
      sets: [{
        key: 'path', name: 'Путь', description: 'За рукопись', relics: ['ink_candle', 'plot_map'],
        unlocked: false, effect_type: 'all_rewards', bonus: 0.03,
      }],
    },
  }
  return mount(CabinetPanel, { props: { manuscripts }, global: { plugins: [createPinia()] } })
}

describe('CabinetPanel', () => {
  it('keeps book details and the existing lists accessible without WebGL', async () => {
    const wrapper = setup()
    await wrapper.setProps({
      manuscripts: {
        ...wrapper.props('manuscripts'),
        journeys: [{ owner_key: 'book', owner_name: 'Первый том', received_milestones: [50] }],
      },
    })
    await wrapper.get('.room-missing button').trigger('click')
    await wrapper.get('.book-row').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).props('title')).toBe('Первый том')
    expect(wrapper.get('dialog progress').attributes('value')).toBe('50')
    expect(wrapper.get('dialog').text()).not.toContain('Книга в шкафу')
    await wrapper.setProps({
      manuscripts: {
        ...wrapper.props('manuscripts'),
        journeys: [{ owner_key: 'book', owner_name: 'Первый том', received_milestones: [50, 100] }],
      },
    })
    expect(wrapper.get('dialog').text()).toContain('Книга в шкафу')
    await wrapper.get('dialog .nf-button--secondary').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).props('title')).toBe('Все рукописи')
    await wrapper.get('.game-detail-close').trigger('click')
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    wrapper.unmount()
  })

  it('renders the legacy relic set with its description in the dialog and keeps locked rewards hidden', async () => {
    const wrapper = setup()
    expect(wrapper.get('[data-view="room"]').attributes('aria-selected')).toBe('true')
    await wrapper.get('[data-view="relics"]').trigger('click')
    expect(wrapper.text()).toContain('Чернильная свеча')
    expect(wrapper.text()).toContain('+1%')
    expect(wrapper.text()).toContain('Достигните рубежа 50% в одном тексте.')
    expect(wrapper.text()).toContain('Неизвестная реликвия')
    await wrapper.get('.relic-card').trigger('click')
    const dialog = wrapper.getComponent(GameDetailDialog)
    expect(dialog.text()).toContain('Первая работа.')
    expect(dialog.props('icon')).toBe('relic-0')
    await dialog.get('.game-detail-close').trigger('click')
    await wrapper.get('.relic-card--locked').trigger('click')
    const locked = wrapper.getComponent(GameDetailDialog)
    expect(locked.props('locked')).toBe(true)
    expect(locked.props('title')).toBe('Неизвестная реликвия')
    expect(locked.text()).toContain('Достигните рубежа 50% в одном тексте.')
    expect(locked.text()).not.toContain('Карта сюжетных поворотов')
    await locked.get('.nf-button--secondary').trigger('click')
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    expect(wrapper.get('.relic-card').text()).toContain('1 / 2')
    await wrapper.get('.relic-card').trigger('click')
    const set = wrapper.getComponent(GameDetailDialog)
    expect(set.text()).toContain('Чернильная свеча')
    expect(set.text()).toContain('Неизвестная реликвия')
    expect(set.text()).not.toContain('Бонус набора')
    wrapper.unmount()
  })

  it('maps the shared catalog by key and counts only earned relics towards set bonuses', async () => {
    const wrapper = setup()
    await wrapper.get('[data-view="relics"]').trigger('click')
    const initial = wrapper.props('manuscripts')
    const earned = ['ink_candle', 'plot_map', 'turning_quill', 'final_lamp', 'first_binding']
    const locked = ['chapter_shelf', 'triple_map', 'finished_shelf']
    const manuscripts: ManuscriptsState = {
      ...initial,
      cabinet: {
        relics: [
          'ink_candle', 'plot_map', 'first_binding', 'chapter_shelf',
          'turning_quill', 'final_lamp', 'triple_map', 'finished_shelf',
        ].map(key => ({
          ...initial.cabinet.relics[earned.includes(key) ? 0 : 1]!, key,
        })),
        sets: [
          { ...initial.cabinet.sets[0]!, key: 'manuscript_path', relics: earned, unlocked: true },
          { ...initial.cabinet.sets[0]!, key: 'authors_library', relics: locked },
        ],
      },
    }
    await wrapper.setProps({ manuscripts })
    expect(wrapper.findAll('.relic-card--locked')).toHaveLength(3)
    expect(wrapper.findAllComponents(GameArt).slice(0, 8).map(image => image.props('icon'))).toEqual([
      'relic-0', 'relic-1', 'relic-4', 'relic-5', 'relic-2', 'relic-3', 'relic-6', 'relic-7',
    ])
    await wrapper.get('.completed-set').trigger('click')
    expect(wrapper.findAll('.relic-card')).toHaveLength(2)
    expect(wrapper.get('.relic-card--locked').text()).toContain('0 / 3')
    await wrapper.get('.relic-card').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('Бонус набора: +3%')
    wrapper.unmount()
  })

  it('uses the highest received milestone without inventing live project progress or changing user titles', async () => {
    const wrapper = setup()
    await wrapper.get('[data-view="journeys"]').trigger('click')
    expect(wrapper.text()).toContain('Рубежи рукописей появятся после работы над проектами.')
    await wrapper.setProps({
      manuscripts: {
        ...wrapper.props('manuscripts'),
        journeys: [
          { owner_key: 'one', owner_name: '🦊 Сказка', received_milestones: [50, 25] },
          { owner_key: 'two', owner_name: null, received_milestones: [100] },
        ],
        milestones: [100, 25, 50, 75].map(progress => ({ progress, name: '', coins: 1, exp: 1, inspiration: 1 })),
      },
    })
    expect(wrapper.get('.journey-list h3').text()).toBe('🦊 Сказка')
    expect(wrapper.get('.journey-list progress').attributes('value')).toBe('50')
    expect(wrapper.text()).toContain('Следующий рубеж · 75%')
    expect(wrapper.text()).toContain('Удалённая рукопись')
    expect(wrapper.text()).toContain('Все рубежи пройдены')
    wrapper.unmount()
  })
})
