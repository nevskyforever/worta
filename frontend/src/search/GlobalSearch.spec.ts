import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import GlobalSearch from './GlobalSearch.vue'
import type { SearchLoader, SearchSnapshot } from './types'

const scope = { projectId: 'p', projectName: 'Повесть' }
const snapshot: SearchSnapshot = { entries: [
  { ...scope, kind: 'document', title: 'Повесть', body: 'Виднелся <маяк>.' },
  { ...scope, kind: 'note', title: 'Маяк', noteId: 'n' },
] }
function setup(load: SearchLoader = async () => snapshot) {
  const openResult = vi.fn().mockResolvedValue(true)
  const wrapper = mount(GlobalSearch, {
    props: { load, openResult },
    global: { plugins: [createPinia()], stubs: { IonIcon: true } },
  })
  return { wrapper, openResult }
}
const settle = async () => { await flushPromises(); await vi.advanceTimersByTimeAsync(80) }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('Worker', undefined)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('loads once, handles fast typing, marks literal text safely and supports keyboard navigation', async () => {
  const load = vi.fn<SearchLoader>().mockResolvedValue(snapshot)
  const { wrapper, openResult } = setup(load)
  try {
    await settle()
    expect(wrapper.text()).toContain('Введите название')
    const input = wrapper.get('input')
    await input.setValue('ма')
    await input.setValue('маяк')
    await settle()
    expect(wrapper.findAll('.hit')).toHaveLength(2)
    expect(wrapper.get('.hit mark').text()).toBe('Маяк')
    expect(wrapper.text()).toContain('Виднелся <маяк>.')
    expect(wrapper.find('маяк').exists()).toBe(false)
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(input.attributes('aria-activedescendant')).toBe('search-hit-1')
    await input.trigger('keydown', { key: 'Enter' })
    expect(openResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'document', matchedText: 'маяк' }))
    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(load).toHaveBeenCalledOnce()
  } finally { wrapper.unmount() }
  expect(load.mock.calls[0]?.[0].aborted).toBe(true)
})

it('opens the selected occurrence even when the title matches and identical phrases span multiple pages', async () => {
  const { wrapper, openResult } = setup(async () => ({
    entries: [{ ...scope, kind: 'document', title: 'Маяк', body: 'маяк '.repeat(42) }],
  }))
  try {
    await wrapper.get('input').setValue('маяк')
    await settle()
    expect(wrapper.get('[role="status"]').text()).toContain('43')
    const first = wrapper.findAll('.hit')
    expect(first).toHaveLength(40)
    expect(first[0]!.get('strong mark').text()).toBe('Маяк')
    expect(first[0]!.find('.occurrence').exists()).toBe(false)
    expect(first[1]!.get('.occurrence').text()).toBe('1 / 42')
    expect(first[39]!.get('.occurrence').text()).toBe('39 / 42')
    await wrapper.get('.more').trigger('click')
    const hits = wrapper.findAll('.hit')
    expect(hits).toHaveLength(43)
    expect(wrapper.find('.more').exists()).toBe(false)
    expect(hits[42]!.get('.snippet mark').text()).toBe('маяк')
    expect(hits[42]!.get('.occurrence').text()).toBe('42 / 42')
    await hits[42]!.trigger('click')
    expect(openResult).toHaveBeenCalledExactlyOnceWith({
      projectId: 'p', kind: 'document', title: 'Маяк', matchedText: 'маяк', matchedOffset: 205,
    })
    expect(wrapper.emitted('close')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it('filters by category, reports blocked navigation and shows the remaining matches on request', async () => {
  const { wrapper, openResult } = setup(async () => ({
    entries: [...snapshot.entries, ...Array.from({ length: 42 }, (_, i) => ({
      ...scope, kind: 'note' as const, title: 'Маяк ' + i, noteId: String(i),
    }))],
  }))
  try {
    await wrapper.get('input').setValue('Маяк')
    await settle()
    expect(wrapper.findAll('.hit')).toHaveLength(40)
    await wrapper.get('.more').trigger('click')
    expect(wrapper.findAll('.hit')).toHaveLength(44)
    await wrapper.findAll('.filters button').find(button => button.text() === 'Тексты')!.trigger('click')
    await settle()
    expect(wrapper.findAll('.hit')).toHaveLength(1)
    openResult.mockResolvedValue(false)
    await wrapper.get('.hit').trigger('click')
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось открыть')
    expect(wrapper.emitted('close')).toBeUndefined()
    await wrapper.get('input').setValue('Пусто')
    await settle()
    expect(wrapper.text()).toContain('Ничего не найдено')
  } finally { wrapper.unmount() }
})

it('distinguishes partial reads and offline state from an empty result and retries without losing the query', async () => {
  const load = vi.fn<SearchLoader>().mockRejectedValueOnce(new Error('private error'))
    .mockResolvedValue({ ...snapshot, partial: true })
  const { wrapper } = setup(load)
  try {
    await wrapper.get('input').setValue('Маяк')
    await settle()
    expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось загрузить')
    expect(wrapper.text()).not.toContain('private error')
    await wrapper.get('.retry').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('Часть материалов')
    expect(wrapper.findAll('.hit')).toHaveLength(2)
    await wrapper.setProps({ offline: true })
    expect(wrapper.find('.hit').exists()).toBe(false)
    expect(wrapper.text()).toContain('подключитесь к сети')
    expect(load).toHaveBeenCalledTimes(2)
    await wrapper.setProps({ offline: false, loading: true })
    expect(load).toHaveBeenCalledTimes(2)
    await wrapper.setProps({ loading: false })
    await settle()
    expect(wrapper.findAll('.hit')).toHaveLength(2)
  } finally { wrapper.unmount() }
})
