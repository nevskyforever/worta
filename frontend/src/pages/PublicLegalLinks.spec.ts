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
  'offers the documents footer outside the form before any data entry on %s', path => {
    history.replaceState({}, '', path)
    const wrapper = mount(path.startsWith('/admin') ? AdminLoginPage : PasswordResetPage,
      { global: { plugins: [createPinia()] } })
    expect(wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
    expect(wrapper.get('footer.public-legal-footer').element).toBe(wrapper.element.lastElementChild)
    const link = wrapper.get('footer.public-legal-footer:last-child a[href="/legal/index.html"]')
    expect(link.attributes('rel')).toBe('noopener noreferrer')
    expect(wrapper.find('form a[href="/legal/index.html"]').exists()).toBe(false)
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('')
    expect(location.hash).toBe('')
    wrapper.unmount()
  })
