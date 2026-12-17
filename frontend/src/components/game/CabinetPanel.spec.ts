import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import type { ManuscriptsState } from '@/types/game'
import CabinetPanel from './CabinetPanel.vue'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import CabinetRoom from './room/CabinetRoom.vue'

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
  it('opens the room directly and keeps books accessible without WebGL or secondary tabs', async () => {
    const wrapper = setup()
    await nextTick()
    await wrapper.setProps({
      manuscripts: {
        ...wrapper.props('manuscripts'),
        journeys: [{ owner_key: 'book', owner_name: 'Первый том', received_milestones: [50] }],
      },
    })
    const room = wrapper.get('.room-stage').element
    expect(wrapper.get('#cabinet-title').text()).toBe('Кабинет')
    expect(wrapper.find('[role="tablist"], [role="tab"], [data-view]').exists()).toBe(false)
    const all = wrapper.get('.room-missing button[data-action="all"]')
    expect(all.text()).toContain('Все рукописи')
    await all.trigger('click')
    expect(wrapper.get('dialog').attributes('aria-label')).toBe('Все рукописи')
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
    expect(wrapper.get('.room-stage').element).toBe(room)
    wrapper.unmount()
  })

  it('renders the legacy relic set with its description in the dialog and keeps locked rewards hidden', async () => {
    const wrapper = setup()
    await nextTick()
    const room = wrapper.get('.room-stage').element
    expect(wrapper.findAll('.room-missing button[data-relic]')).toHaveLength(2)
    const candle = wrapper.get('.room-missing button[data-relic="ink_candle"]')
    expect(candle.attributes('aria-label') || candle.text()).toContain('Чернильная свеча')
    await candle.trigger('click')
    const dialog = wrapper.getComponent(GameDetailDialog)
    expect(dialog.props('title')).toBe('Чернильная свеча')
    expect(dialog.text()).toContain('Первая работа.')
    expect(dialog.text()).toContain('+1%')
    expect(dialog.props('icon')).toBe('relic-0')
    await dialog.get('.game-detail-close').trigger('click')
    const map = wrapper.get('.room-missing button[data-relic="plot_map"]')
    expect(map.attributes('aria-label') || map.text()).toContain('Неизвестная реликвия')
    await map.trigger('click')
    const locked = wrapper.getComponent(GameDetailDialog)
    expect(locked.props('locked')).toBe(true)
    expect(locked.getComponent(GameArt).attributes('data-art')).toBe('unknown')
    expect(locked.props('title')).toBe('Неизвестная реликвия')
    expect(locked.text()).toContain('Достигните рубежа 50% в одном тексте.')
    expect(locked.text()).not.toContain('Карта сюжетных поворотов')
    const path = locked.get('button[data-set="path"]')
    expect(path.text()).toMatch(/1\s*\/\s*2/)
    await path.trigger('click')
    const set = wrapper.getComponent(GameDetailDialog)
    expect(set.props('title')).toBe('Путь')
    expect(set.findAll('.set-member')).toHaveLength(2)
    expect(set.text()).toContain('Чернильная свеча')
    expect(set.text()).toContain('Неизвестная реликвия')
    expect(set.text()).not.toContain('Бонус набора')
    await set.get('button[data-action="back"]').trigger('click')
    expect(wrapper.get('dialog').attributes('aria-label')).toBe('Неизвестная реликвия')
    await wrapper.get('dialog button[data-action="all"]').trigger('click')
    expect(wrapper.get('dialog').attributes('aria-label')).toBe('Все рукописи')
    expect(wrapper.findAll('dialog[open]')).toHaveLength(1)
    expect(wrapper.get('.room-stage').element).toBe(room)
    wrapper.unmount()
  })

  it('maps the shared catalog by key and counts only earned relics towards set bonuses', async () => {
    const wrapper = setup()
    await nextTick()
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
    const room = wrapper.getComponent(CabinetRoom)
    const icons = []
    let lockedCount = 0
    for (const { key } of manuscripts.cabinet.relics) {
      room.vm.$emit('relic', key)
      await nextTick()
      const dialog = wrapper.getComponent(GameDetailDialog)
      icons.push(dialog.props('icon'))
      if (dialog.props('locked')) lockedCount++
      await dialog.get('.game-detail-close').trigger('click')
    }
    expect(lockedCount).toBe(3)
    expect(icons).toEqual([
      'relic-0', 'relic-1', 'relic-4', 'relic-5', 'relic-2', 'relic-3', 'relic-6', 'relic-7',
    ])
    await wrapper.get('button[data-relic="chapter_shelf"]').trigger('click')
    expect(wrapper.findAll('dialog button[data-set]')).toHaveLength(1)
    expect(wrapper.get('button[data-set="authors_library"]').text()).toMatch(/0\s*\/\s*3/)
    await wrapper.get('.game-detail-close').trigger('click')
    await wrapper.get('button[data-relic="ink_candle"]').trigger('click')
    await wrapper.get('button[data-set="manuscript_path"]').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('Бонус набора: +3%')
    wrapper.unmount()
  })

  it('uses the highest received milestone without inventing live project progress or changing user titles', async () => {
    const wrapper = setup()
    await nextTick()
    await wrapper.get('.room-missing button[data-action="all"]').trigger('click')
    expect(wrapper.get('dialog').text()).toContain('Рубежи рукописей появятся после работы над проектами.')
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
    const rows = wrapper.findAll('dialog .book-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('🦊 Сказка')
    expect(rows[1]!.text()).toContain('Удалённая рукопись')
    await rows[0]!.trigger('click')
    expect(wrapper.get('dialog').attributes('aria-label')).toBe('🦊 Сказка')
    expect(wrapper.get('dialog progress').attributes('value')).toBe('50')
    expect(wrapper.get('dialog').text()).toContain('Следующий рубеж · 75%')
    await wrapper.get('dialog .nf-button--secondary').trigger('click')
    await wrapper.findAll('dialog .book-row')[1]!.trigger('click')
    expect(wrapper.get('dialog').text()).toContain('Книга в шкафу')
    expect(wrapper.get('dialog progress').attributes('value')).toBe('100')
    expect(wrapper.get('dialog').text()).not.toContain('Следующий рубеж')
    wrapper.unmount()
  })
})
