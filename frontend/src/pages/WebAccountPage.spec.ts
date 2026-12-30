import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { expect, it, vi } from 'vitest'
import * as web from '@/platform/web/webAccountSession'
import { useLocaleStore } from '@/stores/locale'
import WebAccountPage from './WebAccountPage.vue'

async function workspace(enabled: boolean, visibility: DocumentVisibilityState = 'visible', path = '/cloud?section=settings') {
  let controller: AbortController
  const session = {
    status: path === '/login' ? 'logged_out' : 'unlocked',
    aggregateActivityAvailable: enabled,
    startActivity: vi.fn(() => {
      controller = new AbortController()
      return controller.signal
    }),
    stopActivity: vi.fn(() => controller.abort()),
    recordActivity: vi.fn<(signal: AbortSignal) => Promise<void>>(async () => undefined),
  }
  const owner = vi.spyOn(web, 'webAccountSession').mockReturnValue(session as never)
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'web-workspace', path: '/cloud', meta: { webAccount: true }, component: { template: '<div />' } },
    { name: 'web-login', path: '/login', meta: { webAccount: true }, component: { template: '<div />' } },
  ] })
  await router.push(path)
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility)
  const events = vi.spyOn(window, 'addEventListener')
  const wrapper = mount(WebAccountPage, { global: {
    plugins: [pinia, router],
    stubs: {
      AppShell: { template: '<main><slot name="account" /><slot /></main>' },
      BrowserCloudAccountCard: true, NotificationStack: true, NotificationCenter: true,
    },
  } })
  await flushPromises()
  return {
    session, wrapper,
    listeners: () => events.mock.calls.filter(([name, , options]) => ['pointerdown', 'keydown', 'wheel'].includes(name)
      && typeof options === 'object' && options.signal === controller?.signal),
    changeVisibility(value: DocumentVisibilityState) {
      state.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
    },
    close() {
      wrapper.unmount()
      state.mockRestore()
      events.mockRestore()
      owner.mockRestore()
    },
  }
}

it('offers a single public documents link below the account card on the sign-in page', async () => {
  const page = await workspace(false, 'visible', '/login')
  try {
    expect(page.wrapper.get('.web-account h1').text()).toBe('worta')
    expect(page.wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
    const link = page.wrapper.get('.web-account > footer.public-legal-footer:last-child a[href="/legal/index.html"]')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(page.session.startActivity).not.toHaveBeenCalled()
  } finally { page.close() }
})

it('leaves the documents footer to the settings page and installs no activity listeners on a legacy server', async () => {
  const page = await workspace(false)
  try {
    expect(page.wrapper.find('a[href*="/legal/"]').exists()).toBe(false)
    expect(page.wrapper.find('input[type=checkbox]').exists()).toBe(false)
    expect(page.session.startActivity).not.toHaveBeenCalled()
    expect(page.listeners()).toHaveLength(0)
    expect(page.session.recordActivity).not.toHaveBeenCalled()
  } finally { page.close() }
})

it('observes only trusted foreground input, never background work, lock controls or hidden tabs', async () => {
  const page = await workspace(true, 'hidden')
  const { session } = page
  try {
    expect(session.startActivity).not.toHaveBeenCalled()
    page.changeVisibility('visible')
    expect(session.startActivity).toHaveBeenCalledOnce()
    const signal = session.startActivity.mock.results[0]!.value
    const listeners = page.listeners()
    expect(listeners.map(([name]) => name)).toEqual(['pointerdown', 'keydown', 'wheel'])
    window.dispatchEvent(new Event('keydown'))
    window.dispatchEvent(new Event('focus'))
    expect(session.recordActivity).not.toHaveBeenCalled()
    const pointer = listeners[0]![1] as EventListener
    pointer({ isTrusted: true, target: page.wrapper.get('[data-testid="cloud-account-lock"]').element } as unknown as Event)
    expect(session.recordActivity).not.toHaveBeenCalled()
    session.recordActivity.mockRejectedValueOnce(new Error('offline'))
    pointer({ isTrusted: true } as Event)
    await flushPromises()
    expect(session.recordActivity).toHaveBeenCalledExactlyOnceWith(signal)
    page.changeVisibility('hidden')
    expect(signal.aborted).toBe(true)
    pointer({ isTrusted: true } as Event)
    page.changeVisibility('visible')
    expect(session.startActivity).toHaveBeenCalledTimes(2)
    expect(session.recordActivity).toHaveBeenCalledOnce()
  } finally { page.close() }
  expect(session.stopActivity).toHaveBeenCalledTimes(2)
  expect(session.recordActivity).toHaveBeenCalledOnce()
})
