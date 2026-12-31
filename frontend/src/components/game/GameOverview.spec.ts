import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import { gameStateFixture } from '@/test/gameFixtures'
import type { GameBuff, GameBuffs } from '@/types/game'

import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import GameOverview from './GameOverview.vue'
import GameTabPanel from './GameTabPanel.vue'

function buff(overrides: Partial<GameBuff> = {}): GameBuff {
  return {
    name: 'Эффект',
    description: 'Описание эффекта',
    type: 'positive',
    target: 'exp',
    value: 1,
    stacks: 1,
    duration_minutes: null,
    started_at: null,
    expires_at: null,
    remaining_seconds: null,
    source: null,
    stackable: false,
    ...overrides,
  }
}

function mountOverview(buffs: GameBuffs) {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const state = gameStateFixture()
  return mount(GameOverview, {
    props: {
      profile: state.profile,
      bank: state.bank,
      buffs,
      streakFreezes: state.streak_freezes,
      busy: false,
    },
    global: {
      plugins: [pinia],
      stubs: { AnimatedNumber: true, teleport: true },
    },
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('GameOverview effects', () => {
  it('does not render a timer for a permanent specialization buff', () => {
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [buff({
        name: '⭐️ Квестовая специализация: опыт',
        description: 'Постоянный бонус к коэффициенту опыта за писательские и учебные квесты. +0.02 к параметру за завершение квеста.',
        value: 0.465,
        started_at: '2026-07-14T23:47:49.846175',
        remaining_seconds: 0,
        source: 'Квест',
        stackable: true,
      })],
      negative: [],
    })

    expect(wrapper.get('.buff-list strong').text()).toBe('Квестовая специализация: опыт')
    expect(wrapper.get('.buff-list').getComponent(GameArt).props('compact')).toBe(true)
    expect(wrapper.get('.effect-meta .effect-duration').text()).toBe('Бессрочно')
    expect(wrapper.find('.buff-timer').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps six effects individually accessible next to the totals, including long names and stacks', async () => {
    const name = 'Очень длинное название эффекта для восстановления здоровья персонажа'
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [
        buff({ name, target: 'health_recovery', stacks: 2, value: 0.125 }),
        buff({ name: 'Дополнительное восстановление', target: 'health_recovery', value: 0.25 }),
        buff({ name: 'Опыт', value: 1 }),
        buff({ name: 'Ещё опыт', value: 2 }),
        buff({ name: 'Доход', target: 'coins' }),
        buff({ name: 'Бонус', target: 'coins' }),
      ],
      negative: [],
    })
    expect(wrapper.findAll('.buff-summary-card strong').map(value => value.text())).toEqual(['+0,5', '+3', '+2'])
    expect(wrapper.get('.buff-panel--positive h3 span').text()).toBe('6')
    expect(wrapper.findAll('.buff-list button[aria-haspopup="dialog"]')).toHaveLength(6)
    expect(wrapper.find('.buff-columns .empty-copy').exists()).toBe(false)
    const card = wrapper.get('.buff-list button')
    expect(card.get('strong').text()).toContain(name)
    expect(card.get('.effect-stacks').text()).toBe('×2')
    expect(card.get('.effect-value').text()).toBe('+0,25 · Восстановление здоровья')
    await card.trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain(name)
    wrapper.unmount()
  })

  it('shows only the applicable group and returns to a compact empty state when the last restriction is lifted', async () => {
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [],
      negative: [buff({ type: 'negative', name: 'Ограничение', value: 0.125, stacks: 2 })],
    })
    expect(wrapper.find('.buff-panel--positive').exists()).toBe(false)
    expect(wrapper.get('.buff-panel--negative .effect-value').text()).toBe('−0,25 · Опыт')
    expect(wrapper.get('.buff-summary-card--negative strong').text()).toBe('−0,25')
    await wrapper.setProps({ buffs: gameStateFixture().buffs })
    expect(wrapper.find('.buff-panel').exists()).toBe(false)
    expect(wrapper.find('.buff-summary-grid').exists()).toBe(false)
    expect(wrapper.findAll('.empty-effects .empty-copy')).toHaveLength(2)
    wrapper.unmount()
  })

  it('renders the legacy consumable description and a total-hours countdown', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-06T15:00:00Z'))
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [buff({
        name: '🧪⚡️ Супер бустер опыта',
        description: 'Применено зелье познания',
        value: 10,
        duration_minutes: 60,
        started_at: '2026-09-04T04:06:31.149420Z',
        expires_at: '2026-09-11T01:08:03Z',
        remaining_seconds: 382083,
      })],
      negative: [],
    })

    expect(wrapper.get('.buff-list strong').text()).toBe('Супер бустер опыта')
    expect(wrapper.get('.effect-meta .effect-countdown').text()).toContain('Осталось')
    expect(wrapper.find('.effect-duration').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('Применено зелье познания')
    await wrapper.get('.buff-list button').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('Применено зелье познания')
    expect(wrapper.get('.buff-timer').text()).toBe('106:08:03')

    vi.advanceTimersByTime(1_000)
    await nextTick()
    expect(wrapper.get('.buff-timer').text()).toBe('106:08:02')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('106:08:02')
    wrapper.unmount()
  })

  it('removes expired effects and retains permanent effects while the overview is open', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-06T15:00:00Z'))
    const timing = { expires_at: '2026-09-06T19:00:01', remaining_seconds: 1 }
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [buff({ name: 'Постоянный эффект' }), buff({ ...timing, name: 'Временное усиление' })],
      negative: [buff({ ...timing, name: 'Временное ограничение', type: 'negative' })],
    })
    expect(wrapper.findAll('.buff-timer').map((timer) => timer.text())).toEqual(['00:01', '00:01'])
    await wrapper.get('.buff-panel--negative button').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('−1')
    vi.advanceTimersByTime(1_000)
    await nextTick()

    expect(wrapper.text()).toContain('Постоянный эффект')
    expect(wrapper.text()).not.toContain('Временное усиление')
    expect(wrapper.text()).not.toContain('Временное ограничение')
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    expect(wrapper.emitted('effectsExpired')).toHaveLength(1)
    wrapper.unmount()
  })

  it('uses the confirmed source item art and lists each signed stack in the details', async () => {
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [buff({ name: '💃 Ритм танца', target: 'health_recovery', source: 'My Dance' })],
      negative: [buff({ name: 'Ограничение', value: 0.1, stacks: 3, type: 'negative' })],
    })
    expect(wrapper.get('[data-effect-icon="perfume-1"] strong').text()).toBe('Ритм танца')
    await wrapper.get('.overview-heading .detail-link').trigger('click')
    const detail = wrapper.getComponent(GameDetailDialog)
    expect(detail.text()).toContain('Ритм танца')
    expect(detail.text()).toContain('Ограничение ×3')
    expect(detail.text()).toContain('−0,3')
    wrapper.unmount()
  })

  it('keeps every active modifier in the overview summary', () => {
    const wrapper = mountOverview({
      server_time: '2026-09-06T15:00:00Z',
      positive: [
        buff({ name: 'Опыт', target: 'exp', value: 14.515 }),
        buff({ name: 'Здоровье', target: 'health_recovery', value: 1.3 }),
        buff({ name: 'Монеты', target: 'coins', value: 2.5 }),
      ],
      negative: [],
    })

    expect(wrapper.findAll('.buff-summary-card')).toHaveLength(3)
    expect(wrapper.text()).toContain('+14,515')
    expect(wrapper.text()).toContain('+1,3')
    expect(wrapper.text()).toContain('+2,5')
    wrapper.unmount()
  })
})

describe('Character resource cards', () => {
  it('distinguishes a pending reward from an active coefficient, including the selected specialization', async () => {
    const state = gameStateFixture()
    const wrapper = mountOverview(state.buffs)
    await wrapper.setProps({
      profile: { ...state.profile, pending_bonuses: { session: 0.5 } },
      specializations: {
        ...state.specializations,
        selected: 'ritualist',
        items: [{
          key: 'ritualist', name: 'Ритуалист', selected: true, description: 'Писательские сессии',
          mastery_rank: 2, mastery_experience: 8, passive_bonus: 0.3,
          ability: {
            name: 'Сила ритуала', description: 'Даёт +30% к следующей успешной сессии.',
            pending: true, remaining_seconds: 0, cooldown_hours: 24,
          },
        }],
      },
    })
    expect(wrapper.get('.overview-heading').text()).toContain('Ритуалист · Ранг 2')
    expect(wrapper.findAll('.tag-list button')).toHaveLength(2)
    expect(wrapper.get('.buff-panel--pending h3').text()).toContain('Ожидающие усиления')
    expect(wrapper.get('.tag-list').getComponent(GameArt).props('compact')).toBe(true)
    expect(wrapper.get('.tag-list .effect-value').text()).toBe('+50%')
    expect(wrapper.get('.tag-list').text()).toContain('Сила ритуала')
    expect(wrapper.find('.buff-summary-card').exists()).toBe(false)
    await wrapper.get('.tag-list button').trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).text()).toContain('Бонус следующей успешной сессии: +50%')
    await wrapper.setProps({ profile: state.profile })
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows current profile details and keeps the project freeze selection and busy guard', async () => {
    const state = gameStateFixture()
    const wrapper = mountOverview(state.buffs)
    expect(wrapper.findAll('.resource-card')).toHaveLength(5)
    await wrapper.get('.health-card').trigger('click')
    const dialog = wrapper.getComponent(GameDetailDialog)
    expect(dialog.props('icon')).toBe('health')
    expect(dialog.text()).toContain('80 / 100')
    await wrapper.setProps({ profile: { ...state.profile, health: 99 } })
    expect(dialog.text()).toContain('99 / 100')
    dialog.vm.$emit('close')
    await nextTick()
    await wrapper.get('.freeze-target-select').setValue('project-id')
    await wrapper.setProps({ busy: true })
    expect(wrapper.get('.freeze-panel button').attributes('disabled')).toBeDefined()
    await wrapper.setProps({ busy: false })
    await wrapper.get('.freeze-panel button').trigger('click')
    expect(wrapper.emitted('applyFreeze')).toEqual([['project', 'project-id']])
    wrapper.unmount()
  })

  it('opens the same details in the compact shelf and uses the existing tab navigation', async () => {
    const wrapper = mount(GameTabPanel, {
      props: { modelValue: 'inventory', cloud: true, profile: gameStateFixture().profile },
      global: { plugins: [createPinia()], stubs: { teleport: true } },
    })
    expect(wrapper.findAll('.quick-stat')).toHaveLength(5)
    const coins = wrapper.get('.quick-stat--coins')
    expect(coins.findComponent(GameArt).props('compact')).toBe(true)
    await coins.trigger('click')
    expect(wrapper.getComponent(GameDetailDialog).props('icon')).toBe('coins')
    await wrapper.get('.stat-details .nf-button').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([['shop']])
    expect(wrapper.findComponent(GameDetailDialog).exists()).toBe(false)
    wrapper.unmount()
  })
})
