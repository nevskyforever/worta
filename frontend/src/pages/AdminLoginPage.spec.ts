import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { adminSession } from '@/api/admin'
import { useLocaleStore } from '@/stores/locale'
import AdminLoginPage from './AdminLoginPage.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }))

afterEach(() => {
  vi.restoreAllMocks()
  adminSession.clear()
})

it.each([
  [401, 'invalid_credentials', 'Проверьте логин и пароль администратора.'],
  [403, 'account_blocked', 'Аккаунт заблокирован.'],
  [403, 'insufficient_admin_permissions', 'Не удалось войти.'],
] as const)('reports %s %s without opening the panel', async (status, code, message) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ detail: { code } }), { status }))
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(AdminLoginPage, { global: { plugins: [pinia] } })
  await wrapper.get('input[name="username"]').setValue('admin')
  await wrapper.get('input[name="password"]').setValue('password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe(message)
  expect(adminSession.active()).toBe(false)
  wrapper.unmount()
})
