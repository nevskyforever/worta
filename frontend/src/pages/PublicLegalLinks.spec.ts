import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import AdminLoginPage from './AdminLoginPage.vue'
import PasswordResetPage from './PasswordResetPage.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({}), RouterLink: { template: '<a><slot /></a>' } }))
vi.mock('@/platform/web/webAccountSession', () => ({ webAccountSession: vi.fn() }))
vi.mock('@/api/admin', () => ({ adminSession: { login: vi.fn() } }))

afterEach(() => { history.replaceState({}, '', '/') })

it.each(['/reset-password', '/reset-password#token=test', '/admin/login'])(
  'links to the public documents before data entry on %s', path => {
    history.replaceState({}, '', path)
    const wrapper = mount(path.startsWith('/admin') ? AdminLoginPage : PasswordResetPage,
      { global: { plugins: [createPinia()] } })
    const link = wrapper.get('a[href="/legal/index.html"]')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(link.element.compareDocumentPosition(wrapper.get('input').element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(location.hash).toBe('')
    wrapper.unmount()
  })
