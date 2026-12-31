import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { gameApi } from '@/api/game'
import { settingsApi } from '@/api/settings'
import CabinetRoom from '@/components/game/room/CabinetRoom.vue'
import { getProjectReadRepository } from '@/infrastructure/projects/projectReadRepository'
import { announceDataChange } from '@/services/dataChanges'
import { useNotificationsStore } from '@/stores/notifications'
import { projectFixture } from '@/test/fixtures'
import { gameStateFixture } from '@/test/gameFixtures'
import type { SettingsResponse } from '@/types/content'

import GamePage from './GamePage.vue'

vi.mock('@/api/game', () => ({
  gameApi: {
    state: vi.fn(),
    applyStreakFreeze: vi.fn(),
  },
}))

vi.mock('@/api/settings', () => ({
  settingsApi: {
    get: vi.fn(),
    update: vi.fn(),
  },
}))

const settingsFixture: SettingsResponse = {
  values: { inventory_filter: 'Зелья' },
  platform: 'web',
  capabilities: {
    local_file_sync: false,
    background_file_sync: false,
    native_updates: false,
    remote_api: true,
  },
  editable_keys: ['inventory_filter'],
}

describe('GamePage', () => {
  beforeEach(() => {
    window.sessionStorage.removeItem('nfprogress:game-tab')
    vi.mocked(gameApi.state).mockReset()
    vi.mocked(gameApi.applyStreakFreeze).mockReset()
    vi.mocked(settingsApi.get).mockReset()
    vi.mocked(settingsApi.update).mockReset()
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture())
    vi.mocked(settingsApi.get).mockResolvedValue(settingsFixture)
    vi.mocked(gameApi.applyStreakFreeze).mockResolvedValue({
      ok: true,
      message: 'Заморозка применена.',
      messages: ['Заморозка применена.'],
      result: null,
      state: gameStateFixture({
        streak_freezes: {
          ...gameStateFixture().streak_freezes,
          inventory_count: 1,
          global_available: false,
        },
      }),
    })
  })

  it('loads a native project cover for named stages and refreshes it only on catalog changes', async () => {
    const cover = 'data:image/png;base64,AAAA'
    const project = projectFixture({ id: 'p', cover_image: cover, stages: [projectFixture({ id: 's' })] })
    const list = vi.spyOn(getProjectReadRepository(), 'listProjects').mockResolvedValue([project])
    const state = gameStateFixture({
      manuscripts: {
        ...gameStateFixture().manuscripts,
        journeys: [{ owner_key: 'stage:p:s', owner_name: 'Том', received_milestones: [100] }],
      },
    })
    vi.mocked(gameApi.state).mockResolvedValue(state)
    window.sessionStorage.setItem('nfprogress:game-tab', 'cabinet')
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    const wrapper = mount(GamePage, { global: { plugins: [createPinia()], stubs: { IonIcon: true } } })
    try {
      await flushPromises()
      const book = () => wrapper.getComponent(CabinetRoom).props('journeys')[0]
      expect(book()).toMatchObject({ title: 'Том', coverUrl: cover })
      window.dispatchEvent(new CustomEvent('nfprogress:game-state-updated', { detail: structuredClone(state) }))
      await flushPromises()
      expect(list).toHaveBeenCalledOnce()

      list.mockResolvedValue([{ ...project, cover_image: null }])
      announceDataChange('projects')
      await flushPromises()
      expect(list).toHaveBeenCalledTimes(2)
      expect(book()?.coverUrl).toBeUndefined()
    } finally {
      wrapper.unmount()
      list.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('loads real state and applies an authoritative command response without a redundant reload', async () => {
    const pinia = createPinia()
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture({
      notifications: {
        unread: [{
          id: 'streak-event',
          text: 'Стрик сохранён.',
          tag: 'streak',
          created_at: '2026-08-15T12:00:00',
          status: 'new',
        }],
        read: [],
        unread_count: 1,
      },
    }))
    const wrapper = mount(GamePage, {
      global: {
        plugins: [pinia],
        stubs: { IonIcon: true },
      },
    })
    await flushPromises()

    expect(gameApi.state).toHaveBeenCalledTimes(1)
    expect(settingsApi.get).toHaveBeenCalledTimes(1)
    expect(useNotificationsStore(pinia).gameHistory.unread_count).toBe(1)
    const header = wrapper.get('.game-workspace > .page-header')
    expect(header.get('h1').text()).toBe('Игровой режим')
    expect(header.text()).toBe('Игровой режим')
    expect(wrapper.get('.game-tabs [role="tab"][aria-selected="true"]').text()).toBe('Обзор')
    expect(wrapper.text()).toContain('Дом у моря')

    const freezeButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Применить заморозку'))
    expect(freezeButton).toBeDefined()
    await freezeButton?.trigger('click')
    await flushPromises()

    expect(gameApi.applyStreakFreeze).toHaveBeenCalledWith('global', undefined)
    expect(gameApi.state).toHaveBeenCalledTimes(1)
    expect(useNotificationsStore(pinia).notifications.at(-1)?.message)
      .toBe('Заморозка применена.')
  })

  it('matches main tab composition while retaining migrated game content', async () => {
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture({
      inventory: {
        categories: [{
          key: 'Предметы',
          name: 'Предметы',
          items: [{
            id: 'Предметы:Медаль качества',
            key: 'Медаль качества',
            category: 'Предметы',
            name: '🏅 Медаль качества',
            description: 'Повышает результат следующей успешной сессии на одну ступень.',
            effect: 'Повышает результат следующей успешной сессии на одну ступень',
            count: 1,
            sellable: true,
            usable: true,
            buy: true,
            can_buy: false,
          }],
        }],
      },
      shop: {
        categories: [{
          key: 'Зелья',
          name: 'Зелья',
          items: [{
            id: 'Зелья:Зелье витрины',
            key: 'Зелье витрины',
            category: 'Зелья',
            name: 'Зелье витрины',
            description: 'Описание товара в магазине.',
            effect: 'Эффект товара в магазине.',
            price: 100,
            count: 0,
            sellable: false,
            usable: false,
            buy: true,
            can_buy: true,
          }],
        }],
        custom_awards: { items: [] },
      },
      specializations: {
        selected: 'ritualist',
        unlocks_at_level: 3,
        change_cooldown_days: 14,
        change_days_remaining: 0,
        mastery_thresholds: [0, 3, 8, 15, 25],
        items: [{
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
        }],
      },
      manuscripts: {
        journeys: [{ owner_key: 'project:one', owner_name: 'Роман', received_milestones: [10, 25] }],
        milestones: [],
        cabinet: {
          relics: [{
            key: 'ink_candle',
            unlocked: true,
            name: 'Чернильная свеча',
            description: 'Маленький огонь первой работы над рукописью.',
            condition: 'Достигните рубежа 10% в одном тексте.',
            progress: 1,
            required: 1,
            effect_type: 'writing',
            bonus: 0.01,
            effect_description: 'Даёт +1% к наградам за написанный текст.',
          }],
          sets: [],
        },
      },
    }))
    const wrapper = mount(GamePage, {
      global: { plugins: [createPinia()], stubs: { IonIcon: true } },
    })
    await flushPromises()

    const selectGameTab = async (label: string): Promise<void> => {
      const button = wrapper.findAll('nav.game-tabs [role="tab"]')
        .find((candidate) => candidate.text() === label)
      expect(button).toBeDefined()
      await button!.trigger('click')
      await flushPromises()
    }

    expect(wrapper.get('.overview')).toBeDefined()
    expect(wrapper.find('#writing-session-title').exists()).toBe(false)
    expect(wrapper.find('#daily-challenge-title').exists()).toBe(false)
    expect(wrapper.find('#inventory-title').exists()).toBe(false)
    expect(wrapper.find('#growth-title').exists()).toBe(false)
    expect(wrapper.find('#cabinet-title').exists()).toBe(false)
    expect(wrapper.find('.item-grid').exists()).toBe(false)
    expect(wrapper.find('.relic-card').exists()).toBe(false)

    await selectGameTab('Инвентарь')
    expect(wrapper.get('#inventory-title').text()).toBe('Инвентарь')
    expect(wrapper.get('.item-grid .game-tile-name').text()).toBe('Медаль качества')
    expect(wrapper.get('.item-grid .game-art').attributes('data-art')).toBe('medal')
    await wrapper.get('.item-details').trigger('click')
    expect(wrapper.get('.item-description').text()).toBe('Повышает результат следующей успешной сессии на одну ступень.')
    await wrapper.get('.game-detail-close').trigger('click')

    await selectGameTab('Магазин')
    expect(wrapper.get('#inventory-title').text()).toBe('Магазин')
    expect(wrapper.get('.item-grid').text()).toContain('Зелье витрины')

    await selectGameTab('Развитие')
    expect(wrapper.get('#growth-title').text()).toBe('Способности и задания')
    const specializationTab = wrapper.findAll('.growth-tabs [role="tab"]')
      .find((button) => button.text() === 'Специализация')
    expect(specializationTab).toBeDefined()
    await specializationTab!.trigger('click')
    expect(wrapper.get('.feature-card').text()).toContain('Ритуалист')

    await selectGameTab('Кабинет')
    expect(wrapper.get('#cabinet-title').text()).toBe('Кабинет')
    expect(wrapper.find('.cabinet-room').exists()).toBe(true)
    expect(wrapper.getComponent(CabinetRoom).find('[role="tablist"]').exists()).toBe(false)
    await wrapper.get('.room-missing button[data-relic="ink_candle"]').trigger('click')
    expect(wrapper.get('dialog').attributes('aria-label')).toBe('Чернильная свеча')
    await wrapper.get('.game-detail-close').trigger('click')

    await selectGameTab('Сессии')
    expect(wrapper.get('#writing-session-title').text()).toBe('Писательская сессия')
    expect(wrapper.text()).toContain('Свободный сбалансированный режим без дополнительных условий.')
    expect(wrapper.text()).toContain('Продолжить работу над уже начатым фрагментом текста.')

    await selectGameTab('Испытания')
    expect(wrapper.get('#daily-challenge-title').text()).toBe('Дневное испытание')
    expect(wrapper.get('#weekly-challenge-title').text()).toBe('Недельное испытание')

    await selectGameTab('Награды')
    expect(wrapper.get('#rewards-bank-title').text()).toBe('Награды')

    await selectGameTab('Банк')
    expect(wrapper.get('#rewards-bank-title').text()).toBe('Банк')
    wrapper.unmount()
  })

  it('shows every message returned by a game command', async () => {
    vi.mocked(gameApi.applyStreakFreeze).mockResolvedValue({
      ok: true,
      message: 'Первое событие.',
      messages: ['Первое событие.', 'Второе событие.'],
      result: null,
      state: gameStateFixture(),
    })
    const pinia = createPinia()
    const wrapper = mount(GamePage, {
      global: { plugins: [pinia], stubs: { IonIcon: true } },
    })
    await flushPromises()

    const freezeButton = wrapper
      .findAll('button')
      .find((button) => button.text().includes('Применить заморозку'))
    await freezeButton?.trigger('click')
    await flushPromises()

    const messages = useNotificationsStore(pinia).notifications.map(({ message }) => message)
    expect(messages).toEqual(expect.arrayContaining(['Первое событие.', 'Второе событие.']))
    wrapper.unmount()
  })

  it('shows active bank products beside coins instead of inflation', async () => {
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture({
      bank: {
        ...gameStateFixture().bank,
        credit: {
          principal: 500,
          interest_rate: 3,
          interest: 15,
          total: 515,
          remaining: 400,
          daily_payment: 50,
          status: 'Активен',
          opened_at: null,
          return_date: null,
          paid_amount: 115,
          overdue_days: 0,
        },
        deposit: {
          principal: 700,
          interest_rate: 2,
          interest: 14,
          total: 714,
          available_interest: 14,
          allow_interest_withdrawal: true,
          status: 'Активен',
          opened_at: null,
          return_date: null,
        },
      },
    }))
    const wrapper = mount(GamePage, {
      global: { plugins: [createPinia()], stubs: { IonIcon: true } },
    })
    await flushPromises()

    const overview = wrapper.get('.overview')
    expect(overview.text()).toContain('Кредит: 400')
    expect(overview.text()).toContain('Вклад: 714')
    expect(overview.text()).not.toContain('Инфляция')
    wrapper.unmount()
  })

  it('summarizes stacked buffs and keeps the detailed lists scrollable', async () => {
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture({
      buffs: {
        server_time: '2026-08-15T12:00:00',
        positive: [
          {
            name: 'Бонус опыта',
            description: 'Бонус',
            type: 'positive',
            target: 'exp',
            value: 0.02,
            stacks: 2,
            duration_minutes: null,
            started_at: null,
            expires_at: null,
            remaining_seconds: null,
            source: null,
            stackable: true,
          },
        ],
        negative: [
          {
            name: 'Штраф опыта',
            description: 'Штраф',
            type: 'negative',
            target: 'exp',
            value: 0.01,
            stacks: 3,
            duration_minutes: null,
            started_at: null,
            expires_at: null,
            remaining_seconds: null,
            source: null,
            stackable: true,
          },
        ],
      },
    }))
    const wrapper = mount(GamePage, {
      global: { plugins: [createPinia()], stubs: { IonIcon: true } },
    })
    await flushPromises()

    expect(wrapper.findAll('.buff-summary-card')).toHaveLength(2)
    expect(wrapper.get('.buff-summary-card--positive').text()).toContain('+0.04')
    expect(wrapper.get('.buff-summary-card--negative').text()).toContain('−0.03')
    expect(wrapper.findAll('.buff-panel .buff-list')).toHaveLength(2)
    wrapper.unmount()
  })

  it('opens purchase confirmation for an item bought from the inventory', async () => {
    vi.mocked(gameApi.state).mockResolvedValue(gameStateFixture({
      inventory: {
        categories: [{
          key: 'Зелья',
          name: 'Зелья',
          items: [{
            id: 'Зелья:Зелье воскрешения',
            key: 'Зелье воскрешения',
            category: 'Зелья',
            name: 'Зелье воскрешения',
            description: 'Полностью восстанавливает здоровье',
            price: 100,
            count: 1,
            sellable: true,
            usable: true,
            buy: true,
            can_buy: true,
          }],
        }],
      },
    }))
    const wrapper = mount(GamePage, {
      global: {
        plugins: [createPinia()],
        stubs: {
          IonIcon: true,
          PurchaseConfirmDialog: {
            props: ['item', 'count'],
            template: '<div v-if="item" class="purchase-confirm-stub">{{ item.name }} ×{{ count }}</div>',
          },
        },
      },
    })
    await flushPromises()

    const inventoryTab = wrapper.findAll('[role="tab"]')
      .find((button) => button.text() === 'Инвентарь')
    await inventoryTab?.trigger('click')

    await wrapper.get('.item-details').trigger('click')
    expect(wrapper.find('.purchase-confirm-stub').exists()).toBe(false)
    const buyButton = wrapper.findAll('.item-actions button')
      .find((button) => button.text() === 'Купить')
    expect(buyButton).toBeDefined()
    await buyButton!.trigger('click')

    expect(wrapper.findAll('.game-detail')).toHaveLength(1)
    expect(wrapper.get('.purchase-confirm-stub').text())
      .toContain('Зелье воскрешения ×1')
    wrapper.unmount()
  })
})
