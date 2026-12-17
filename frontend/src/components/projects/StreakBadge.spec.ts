import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createPinia } from 'pinia'

import GameArt from '../game/GameArt.vue'
import { useLocaleStore } from '@/stores/locale'
import StreakBadge from './StreakBadge.vue'

describe('StreakBadge', () => {
  it.each([
    ['Start', 'streak-fire', 'начат сегодня'],
    ['Go', 'streak-rocket', 'продлён сегодня'],
    ['Active', 'streak-wait', 'ещё не продлён сегодня'],
    ['Freeze', 'streak-frozen', 'заморожен'],
    ['Complete', 'streak-cup', 'завершён'],
    ['Lose 4', 'streak-broken', 'потерян (4 дн.)'],
    ['Lose 4 Start', 'streak-restart', 'потерян (4 дн.) и начат заново'],
    ['No', 'streak-moon', 'ещё не начат'],
  ])('pairs %s with its illustration and accessible text', (status, icon, label) => {
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    const wrapper = mount(StreakBadge, {
      props: { length: 4, status, compact: true, showMax: true, maxLength: 15 },
      global: { plugins: [pinia] },
    })
    expect(wrapper.getComponent(GameArt).props('icon')).toBe(icon)
    expect(wrapper.getComponent(GameArt).props('compact')).toBe(true)
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toContain(label)
    expect(wrapper.get('[role="status"]').attributes('aria-label')).toContain('Максимум: 15 дн.')
    wrapper.unmount()
  })

  it('removes the entire badge only for an explicitly disabled streak', async () => {
    const wrapper = mount(StreakBadge, {
      props: { length: 0, status: 'Off' },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.find('.streak-badge').exists()).toBe(false)
    expect(wrapper.findComponent(GameArt).exists()).toBe(false)
    await wrapper.setProps({ status: 'No' })
    expect(wrapper.get('.streak-badge strong').text()).toBe('0')
    expect(wrapper.getComponent(GameArt).props('icon')).toBe('streak-moon')
    await wrapper.setProps({ status: 'Off' })
    expect(wrapper.find('[role="status"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
