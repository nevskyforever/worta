import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import PublicLegalLink from '@/components/agreement/PublicLegalLink.vue'
import * as runtime from '@/platform/runtime'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import AdminLoginPage from './AdminLoginPage.vue'
import PasswordResetPage from './PasswordResetPage.vue'
import WebAccountPage from './WebAccountPage.vue'

vi.mock('@/platform/web/webAccountSession', () => ({ webAccountSession: () => ({ status: 'unlocked' }) }))
vi.mock('@/platform/web/webSettingsAdapter', () => ({ webSettingsKey: Symbol(), webSettingsAdapter: () => ({}) }))

enableAutoUnmount(afterEach)
afterEach(() => {
  history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

it.each(['/reset-password', '/reset-password#token=test', '/admin/login'])(
  'links to the public documents before data entry on %s', path => {
    history.replaceState({}, '', path)
    const router = createRouter({ history: createMemoryHistory(), routes: [
      { name: 'web-login', path: '/', component: { template: '<div />' } },
    ] })
    const wrapper = mount(path.startsWith('/admin') ? AdminLoginPage : PasswordResetPage,
      { global: { plugins: [createPinia(), router] } })
    const link = wrapper.get('a[href="/legal/index.html"]')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(link.attributes('referrerpolicy')).toBe('no-referrer')
    expect(link.element.compareDocumentPosition(wrapper.get('input').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(location.hash).toBe('')
  })

it('keeps the documents available in Web account settings after sign-in', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { name: 'web-workspace', path: '/cloud', meta: { webAccount: true }, component: WebAccountPage },
  ] })
  await router.push('/cloud?section=settings')
  const wrapper = mount(WebAccountPage, { global: {
    plugins: [createPinia(), router],
    stubs: {
      AppShell: { template: '<div><slot name="account" /><slot /></div>' },
      BrowserCloudAccountCard: true, CloudAccountActions: true,
      NotificationCenter: true, NotificationStack: true,
    },
  } })
  await flushPromises()
  expect(wrapper.get('.cloud-sync-card a[href="/legal/index.html"]').attributes('referrerpolicy')).toBe('no-referrer')
})

it('updates the public link label in every supported language without changing the address', async () => {
  const pinia = createPinia()
  const wrapper = mount(PublicLegalLink, { global: { plugins: [pinia] } })
  const labels = new Set<string>()
  for (const { code } of SUPPORTED_LANGUAGES) {
    useLocaleStore(pinia).language = code
    await wrapper.vm.$nextTick()
    const link = wrapper.get('a[href="/legal/index.html"]')
    expect(link.text()).not.toBe('')
    labels.add(link.text())
  }
  expect(labels.size).toBe(SUPPORTED_LANGUAGES.length)
})

it('does not expose the Web link in Desktop', () => {
  vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
  const wrapper = mount(PublicLegalLink, { global: { plugins: [createPinia()] } })
  expect(wrapper.find('a').exists()).toBe(false)
})
