import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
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
  await view.setProps({ symbols: undefined })
  expect(view.find('.workspace-summary--today').exists()).toBe(false)
  expect(view.find('.workspace-summary--streak').exists()).toBe(true)
  await view.setProps({ globalStreak: null })
  expect(view.find('.workspace-summaries').exists()).toBe(false)
  view.unmount()
})
