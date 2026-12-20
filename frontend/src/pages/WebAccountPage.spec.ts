import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { expect, it, vi } from 'vitest'
import * as web from '@/platform/web/webAccountSession'
import { useLocaleStore } from '@/stores/locale'
import WebAccountPage from './WebAccountPage.vue'

it('offers a separate unchecked activity choice in settings and listens only during the selected interval', async () => {
  const controller = new AbortController()
  const session = {
    status: 'unlocked',
    activityDocument: { document_id: 'wotra.activity_consent', document_type: 'personal_data_consent',
      title: 'Статистика активности', content: 'Полный текст добровольного согласия.', revision: '2', language: 'ru',
      mandatory: false, requires_explicit_acceptance: true, accepted: true },
    enableActivity: vi.fn(() => controller.signal),
    disableActivity: vi.fn(() => controller.abort()),
    recordActivity: vi.fn(async () => undefined),
  }
  const owner = vi.spyOn(web, 'webAccountSession').mockReturnValue(session as never)
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'web-workspace', path: '/cloud', meta: { webAccount: true }, component: { template: '<div />' } },
  ] })
  await router.push('/cloud?section=settings')
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const events = vi.spyOn(window, 'addEventListener')
  const wrapper = mount(WebAccountPage, { global: {
    plugins: [pinia, router],
    stubs: {
      AppShell: { template: '<main><slot name="account" /><slot /></main>' },
      BrowserCloudAccountCard: true, CloudAccountActions: true, NotificationStack: true, NotificationCenter: true,
    },
  } })
  try {
    await flushPromises()
    const field = wrapper.get<HTMLInputElement>('.activity-consent input[type=checkbox]')
    expect(field.element.checked).toBe(false)
    expect(wrapper.get('.activity-consent').text()).toContain('Полный текст добровольного согласия.')
    expect(wrapper.get('.activity-consent').text()).toContain('из этой вкладки')
    expect(session.enableActivity).not.toHaveBeenCalled()
    const listenerCount = events.mock.calls.length
    await field.setValue(true)
    expect(session.enableActivity).toHaveBeenCalledExactlyOnceWith(session.activityDocument)
    const listeners = events.mock.calls.slice(listenerCount).filter(([, , options]) =>
      typeof options === 'object' && options.signal === controller.signal)
    expect(listeners.map(([name]) => name)).toEqual(['pointerdown', 'keydown', 'wheel'])
    window.dispatchEvent(new Event('keydown'))
    expect(session.recordActivity).not.toHaveBeenCalled()
    await field.setValue(false)
    expect(controller.signal.aborted).toBe(true)
    expect(field.element.checked).toBe(false)
  } finally {
    wrapper.unmount()
    events.mockRestore()
    owner.mockRestore()
  }
})
