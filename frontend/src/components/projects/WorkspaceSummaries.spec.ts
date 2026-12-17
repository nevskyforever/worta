import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
import GameArt from '../game/GameArt.vue'
import WorkspaceSummaries from './WorkspaceSummaries.vue'

it('shows only available phone summaries and distinguishes zero from missing data', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const view = mount(WorkspaceSummaries, {
    props: { phone: true, symbols: 0, globalStreak: { enabled: true, status: 'Go', length: 12, max_length: 15 } },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  expect(view.get('.workspace-summary--today strong').text()).toBe('0 символов')
  expect(view.get('.workspace-summary--streak strong').text()).toBe('12 дней')
  expect(view.getComponent(GameArt).props('icon')).toBe('streak-rocket')
  await view.setProps({ symbols: undefined })
  expect(view.find('.workspace-summary--today').exists()).toBe(false)
  expect(view.find('.workspace-summary--streak').exists()).toBe(true)
  await view.setProps({ globalStreak: null })
  expect(view.find('.workspace-summaries').exists()).toBe(false)
  view.unmount()
})

it.each([false, true])('removes the Off streak section and its empty container on phone=%s', async (phone) => {
  const globalStreak = { enabled: true, status: 'Off', length: 0, max_length: 0 }
  const view = mount(WorkspaceSummaries, {
    props: { phone, globalStreak },
    global: { plugins: [createPinia()], stubs: { IonIcon: true } },
  })
  expect(view.find('.workspace-summaries').exists()).toBe(false)
  await view.setProps({ symbols: 0 })
  expect(view.find('.workspace-summary--today').exists()).toBe(true)
  expect(view.find('.workspace-summary--streak').exists()).toBe(false)
  await view.setProps({ globalStreak: { ...globalStreak, status: 'No' } })
  expect(view.getComponent(GameArt).props('icon')).toBe('streak-moon')
  await view.setProps({ globalStreak: { ...globalStreak, enabled: false, status: 'No' } })
  expect(view.find('.workspace-summary--streak').exists()).toBe(false)
  view.unmount()
})
