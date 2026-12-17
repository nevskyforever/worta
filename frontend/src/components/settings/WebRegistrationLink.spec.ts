import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
import WebRegistrationLink from './WebRegistrationLink.vue'

enableAutoUnmount(afterEach)

afterEach(() => vi.restoreAllMocks())

function policy(mode: string, enabled = mode !== 'closed') {
  return new Response(JSON.stringify({ mode, registration_enabled: enabled, requires_approval: mode === 'approval' }))
}

function link() {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return mount(WebRegistrationLink, { global: { plugins: [pinia], stubs: { RouterLink: RouterLinkStub } } })
}

it.each(['open', 'approval'])('shows a registration link only after loading the %s policy', async mode => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(policy(mode))
  const wrapper = link()
  expect(wrapper.find('a').exists()).toBe(false)
  await flushPromises()
  expect(request).toHaveBeenCalledWith('/api/v1/auth/registration', expect.objectContaining({
    credentials: 'omit', cache: 'no-store',
  }))
  expect(wrapper.getComponent(RouterLinkStub).props('to')).toEqual({ name: 'web-register' })
  expect(wrapper.text()).toBe('Регистрация')
})

it.each(['closed', 'unexpected', 'disabled', 'offline'])('hides the link when the mode is %s', async mode => {
  const request = vi.spyOn(globalThis, 'fetch')
  if (mode === 'offline') request.mockRejectedValueOnce(new Error('offline'))
  else request.mockResolvedValueOnce(mode === 'disabled' ? policy('open', false) : policy(mode))
  const wrapper = link()
  await flushPromises()
  expect(wrapper.find('a').exists()).toBe(false)
})

it('refreshes the policy when the sign-in tab is restored and stops on unmount', async () => {
  const request = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(policy('approval'))
    .mockResolvedValueOnce(policy('closed'))
  const wrapper = link()
  await flushPromises()
  expect(wrapper.find('a').exists()).toBe(true)
  window.dispatchEvent(new Event('pageshow'))
  await flushPromises()
  expect(wrapper.find('a').exists()).toBe(false)
  wrapper.unmount()
  window.dispatchEvent(new Event('pageshow'))
  expect(request).toHaveBeenCalledTimes(2)
})
