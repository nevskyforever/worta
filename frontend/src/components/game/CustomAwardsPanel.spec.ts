import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SQLiteSettingsRepository } from '@/infrastructure/sqlite/settingsRepository'
import * as runtime from '@/platform/runtime'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
import { useLocaleStore } from '@/stores/locale'
import type { CustomAwardsState } from '@/types/game'

import CustomAwardsPanel from './CustomAwardsPanel.vue'

const awards: CustomAwardsState = {
  items: [{
    id: 'award-1', name: 'Прогулка', description: 'Награда',
    base_price: 40, apply_inflation: true, price: 58, sell_price: 43.5,
    count: 0, available_in_shop: true, sellable: true, usable: true, can_buy: true,
  }],
}

function mountPanel(appearanceScope = 'test-profile') {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return mount(CustomAwardsPanel, {
    props: { awards, busy: false },
    global: { plugins: [pinia], provide: { [webSettingsKey]: { appearanceScope } } },
  })
}

async function editFirst(wrapper: ReturnType<typeof mountPanel>) {
  await wrapper.get('.award-card').trigger('click')
  await wrapper.get('.award-edit').trigger('click')
}

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    get length() { return values.size },
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CustomAwardsPanel', () => {
  it('retains the draft and selected icon on failure and clears them only after confirmation', async () => {
    const wrapper = mountPanel()
    await wrapper.get('.award-create').trigger('click')
    const choices = wrapper.findAll('.award-palette button')
    expect(choices).toHaveLength(33)
    expect(choices[0]!.attributes('aria-label')).toBe('Кубок')
    expect(choices[0]!.attributes('aria-pressed')).toBe('true')
    const name = wrapper.get<HTMLInputElement>('.award-form input')
    await name.setValue('Кофе')
    await wrapper.get('[aria-label="Кофе"]').trigger('click')
    await wrapper.get('.award-form').trigger('submit')
    await wrapper.setProps({ busy: true })
    await wrapper.setProps({ busy: false, awards: { items: [...awards.items] } })
    expect(name.element.value).toBe('Кофе')
    expect(wrapper.get('[aria-pressed="true"]').attributes('aria-label')).toBe('Кофе')
    expect(localStorage.length).toBe(0)
    await wrapper.get('.award-form').trigger('submit')
    const coffee = { ...awards.items[0]!, id: 'new', name: 'Кофе', base_price: 100, apply_inflation: false }
    await wrapper.setProps({ awards: { items: [coffee] } })
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('.award-card [data-art="coffee"]').exists()).toBe(true)
    await editFirst(wrapper)
    await wrapper.get('.award-form input').setValue('Чай')
    await wrapper.get('.award-form').trigger('submit')
    expect(wrapper.emitted('update')?.[0]).toEqual(['new', 'Чай', 100, false])
    await wrapper.setProps({ awards: { items: [coffee] } })
    expect(wrapper.get<HTMLInputElement>('.award-form input').element.value).toBe('Чай')
    await wrapper.setProps({ awards: { items: [{ ...coffee, name: 'Чай' }] } })
    expect(wrapper.find('dialog').exists()).toBe(false)
    await vi.waitFor(() => expect(localStorage.length).toBe(1))
  })

  it('emits only the original name, base price and inflation flag, preserving user emoji', async () => {
    const wrapper = mountPanel()
    await wrapper.get('.award-create').trigger('click')
    const fields = wrapper.findAll<HTMLInputElement>('.award-form input')
    await fields[0]!.setValue('☕ Кофе')
    await fields[1]!.setValue(40)
    await fields[2]!.setValue(true)
    await wrapper.get('.award-form').trigger('submit')
    expect(wrapper.emitted('create')?.[0]).toEqual(['☕ Кофе', 40, true])
  })

  it('keeps the displayed effective price separate from the editable base price', async () => {
    const wrapper = mountPanel()
    expect(wrapper.text()).toContain('58 монет')
    await editFirst(wrapper)
    const fields = wrapper.findAll<HTMLInputElement>('.award-form input')
    expect(fields[0]!.element.value).toBe('Прогулка')
    expect(fields[1]!.element.value).toBe('40')
    expect(fields[2]!.element.checked).toBe(true)
  })

  it('changes artwork without a game transaction and isolates browser preferences per account', async () => {
    const wrapper = mountPanel()
    await editFirst(wrapper)
    await wrapper.get('[aria-label="Пицца"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('update')).toBeUndefined()
    await vi.waitFor(() => expect(localStorage.length).toBe(1))
    expect(localStorage.key(0)).toMatch(/^frontend_award_icons\.[0-9a-f]{64}$/)
    expect(localStorage.getItem(localStorage.key(0)!)).toBe('pizza')
    wrapper.unmount()
    const again = mountPanel()
    await vi.waitFor(() => expect(again.find('.award-card [data-art=pizza]').exists()).toBe(true))
    const other = mountPanel('another-account')
    await editFirst(other)
    expect(other.get('[aria-pressed=true]').attributes('aria-label')).toBe('Кубок')
    await editFirst(again)
    await again.get('[aria-label="Кубок"]').trigger('click')
    await again.get('form').trigger('submit')
    await vi.waitFor(() => expect(localStorage.length).toBe(0))
  })

  it.each([undefined, { 'award-1': 'future-icon' }])('reads old or unknown icon preferences without rewriting game data (%j)', async saved => {
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    const read = vi.spyOn(SQLiteSettingsRepository.prototype, 'getAll').mockResolvedValue(
      saved ? { frontend_award_icons: saved } : {},
    )
    const write = vi.spyOn(SQLiteSettingsRepository.prototype, 'set').mockResolvedValue()
    const wrapper = mountPanel()
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    expect(wrapper.find('.award-card [data-art=cup]').exists()).toBe(true)
    await editFirst(wrapper)
    expect(wrapper.get('[aria-pressed=true]').attributes('aria-label')).toBe('Кубок')
    await wrapper.get('.game-detail-close').trigger('click')
    expect(write).not.toHaveBeenCalled()
    expect(wrapper.emitted('update')).toBeUndefined()
    expect(wrapper.props('awards')).toEqual(awards)
  })

  it('persists desktop artwork in settings, preserving other choices and discarding invalid icons', async () => {
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    vi.spyOn(SQLiteSettingsRepository.prototype, 'getAll').mockResolvedValue({
      frontend_award_icons: { 'award-1': 'tea', 'award-2': 'coffee', other: 'invalid' },
    })
    const write = vi.spyOn(SQLiteSettingsRepository.prototype, 'set').mockResolvedValue()
    const wrapper = mountPanel()
    await vi.waitFor(() => expect(wrapper.find('.award-card [data-art=tea]').exists()).toBe(true))
    await editFirst(wrapper)
    await wrapper.get('[aria-label="Кино"]').trigger('click')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('frontend_award_icons', {
      'award-1': 'cinema', 'award-2': 'coffee',
    }))
    expect(localStorage.length).toBe(0)
  })

  it.each(['buy', 'use', 'sell'])('guards quantity and sends the selected award ID for %s', async action => {
    const wrapper = mountPanel()
    await wrapper.setProps({ awards: { items: [{ ...awards.items[0]!, count: 2 }] } })
    await wrapper.get('.award-card').trigger('click')
    const count = wrapper.get('.count-field input')
    const target = wrapper.get<HTMLButtonElement>('.award-' + action)
    await count.setValue(0)
    expect(target.element.disabled).toBe(true)
    await count.setValue(3)
    expect(target.element.disabled).toBe(action !== 'buy')
    await count.setValue(2)
    await wrapper.setProps({ busy: true })
    expect(target.element.disabled).toBe(true)
    expect(wrapper.get<HTMLButtonElement>('.game-detail-close').element.disabled).toBe(false)
    await wrapper.setProps({ busy: false })
    await target.trigger('click')
    expect(wrapper.emitted(action)).toEqual([['award-1', 2]])
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('lets the user close a failed form when the web account remains locked for writing', async () => {
    const wrapper = mountPanel()
    await wrapper.get('.award-create').trigger('click')
    await wrapper.get('.award-form input').setValue('Кино')
    await wrapper.get('form').trigger('submit')
    await wrapper.setProps({ busy: true })
    expect(wrapper.get<HTMLButtonElement>('.game-detail-close').element.disabled).toBe(true)
    await wrapper.setProps({ error: 'Не удалось сохранить изменения.' })
    expect(wrapper.get('dialog [role=alert]').text()).toContain('Не удалось')
    expect(wrapper.get<HTMLButtonElement>('[type=submit]').element.disabled).toBe(true)
    await wrapper.get('.game-detail-close').trigger('click')
    expect(wrapper.find('dialog').exists()).toBe(false)
  })

  it('keeps the card until confirmed removal and shows the empty state afterwards', async () => {
    const wrapper = mountPanel()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await wrapper.get('.award-card').trigger('click')
    await wrapper.get('.danger-button').trigger('click')
    expect(wrapper.emitted('remove')).toBeUndefined()
    await wrapper.get('.danger-button').trigger('click')
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('remove')).toEqual([['award-1']])
    await wrapper.setProps({ awards: { items: [] } })
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('.empty-copy').exists()).toBe(true)
  })
})
