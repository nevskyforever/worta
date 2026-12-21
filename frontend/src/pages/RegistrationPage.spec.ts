import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import RegistrationPage from './RegistrationPage.vue'

enableAutoUnmount(afterEach)

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const registration = '/api/v1/auth/register'
const verify = '/api/v1/auth/email/verify'
const resend = '/api/v1/auth/email/verification/request'
const password = 'example test password'
const terms = 'Регистрируясь, вы соглашаетесь с Политикой обработки персональных данных и принимаете Условия использования.'

afterEach(() => {
  vi.restoreAllMocks()
  history.replaceState({}, '', '/')
})

async function page(mode: 'approval' | 'open' | 'closed', link?: string) {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  history.replaceState({}, '', link ?? '/register')
  const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({
    mode, registration_enabled: mode !== 'closed', requires_approval: mode === 'approval',
  }))
  const wrapper = mount(RegistrationPage, {
    attachTo: document.body,
    props: { verification: !!link },
    global: { plugins: [pinia], stubs: { RouterLink: true } },
  })
  await flushPromises()
  const submit = async () => {
    await wrapper.get('form').trigger('submit')
    await flushPromises()
  }
  async function fill() {
    await wrapper.get('input[autocomplete=username]').setValue('  Writer  ')
    await wrapper.get('input[type=email]').setValue('demo@example.test')
    for (const field of wrapper.findAll('input[type=password]')) await field.setValue(password)
  }
  return { wrapper, transport, submit, fill }
}

it('does not expose a form or send credentials when registration is closed', async () => {
  const { wrapper, submit, transport } = await page('closed')
  expect(wrapper.text()).toContain('только по приглашению')
  expect(wrapper.text()).not.toContain(terms)
  expect(wrapper.find('input').exists()).toBe(false)
  await submit()
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(['open', 'approval'] as const)('handles the complete %s registration and verification resend', async mode => {
  const { wrapper, transport, submit, fill } = await page(mode)
  expect(wrapper.get('button').text()).toBe(mode === 'open' ? 'Зарегистрироваться' : 'Подать заявку')
  expect(wrapper.get('button[type=submit]').element.previousElementSibling?.textContent).toBe(terms)
  await fill()
  const confirmation = wrapper.findAll('input[type=password]')[1]!
  await confirmation.setValue('unmatched password')
  await submit()
  expect(wrapper.get('[role=alert]').text()).toContain('не совпадают')
  expect(transport).toHaveBeenCalledTimes(1)
  await confirmation.setValue(password)
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(transport.mock.calls[1]?.[0]).toBe(registration)
  expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body))).toEqual({
    username: 'Writer', email: 'demo@example.test', password,
  })
  expect(wrapper.find('input[type=password]').exists()).toBe(false)
  expect(wrapper.text()).not.toContain(terms)
  expect(wrapper.get('[role=status]').text()).toContain('письмо')
  transport.mockResolvedValueOnce(json({ code: 'verification_request_accepted' }, 202))
  await submit()
  expect(transport.mock.calls[2]?.[0]).toBe(resend)
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({ email: 'demo@example.test' })
})

it.each(['username_reserved', 'username_unavailable'])('lets the user correct a rejected login (%s)', async code => {
  const { wrapper, transport, submit, fill } = await page('open')
  await fill()
  transport.mockResolvedValueOnce(json({ detail: { code } }, 409))
  await submit()
  const name = wrapper.get('input[autocomplete=username]')
  const alert = wrapper.get('[role=alert]')
  expect(alert.text()).toBe('Выберите другой логин')
  expect(name.attributes('aria-invalid')).toBe('true')
  expect(name.attributes('aria-describedby')).toBe(alert.attributes('id'))
  expect(document.activeElement).toBe(name.element)
  expect(wrapper.find('[role=status]').exists()).toBe(false)
  await name.setValue('AnotherWriter')
  expect(wrapper.find('[role=alert]').exists()).toBe(false)
  expect(name.attributes('aria-invalid')).toBe('false')
  expect(name.attributes('aria-describedby')).toBeUndefined()
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))).toEqual({
    username: 'AnotherWriter', email: 'demo@example.test', password,
  })
  expect(wrapper.get('[role=status]').text()).toContain('письмо')
})

it('closes the form when the server changes policy during sign-up', async () => {
  const { wrapper, transport, submit, fill } = await page('open')
  await fill()
  transport.mockResolvedValueOnce(json({ detail: { code: 'registration_closed' } }, 403))
  await submit()
  expect(wrapper.text()).toContain('только по приглашению')
  expect(wrapper.find('input').exists()).toBe(false)
})

it.each([
  ['active', 'active', 'можно войти'],
  ['pending', 'approval_required', 'ожидает одобрения'],
  ['pending', 'capacity_reached', 'Свободных мест пока нет'],
])('confirms email only on request and shows the server result %s / %s after closure', async (status, activation, notice) => {
  const { wrapper, transport, submit } = await page('closed', '/verify-email#token=demo')
  expect(wrapper.text()).not.toContain(terms)
  expect(location.hash).toBe('')
  expect(transport).toHaveBeenCalledTimes(1)
  transport.mockResolvedValueOnce(json({ code: 'email_verified', account_status: status, activation }))
  await submit()
  expect(transport.mock.calls[1]?.[0]).toBe(verify)
  expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body))).toEqual({ token: 'demo' })
  expect(wrapper.get('[role=status]').text()).toContain(notice)
  await submit()
  expect(transport).toHaveBeenCalledTimes(2)
  expect(wrapper.get('[role=status]').text()).toContain(notice)
})

it('does not report an approval request when the server omits the activation result', async () => {
  const { wrapper, transport, submit } = await page('open', '/verify-email?token=demo')
  expect(location.search).toBe('')
  transport.mockResolvedValueOnce(json({ code: 'email_verified' }))
  await submit()
  expect(wrapper.get('[role=alert]').text()).toContain('недоступен')
  expect(wrapper.find('[role=status]').exists()).toBe(false)
})

it('allows requesting a replacement link for an expired verification token', async () => {
  const { wrapper, transport, submit } = await page('approval', '/verify-email#token=demo')
  transport.mockResolvedValueOnce(json({ detail: { code: 'invalid_or_expired_token' } }, 400))
  await submit()
  expect(wrapper.get('[role=status]').text()).toContain('устарела')
  await wrapper.get('input[type=email]').setValue('demo@example.test')
  transport.mockResolvedValueOnce(json({ code: 'verification_request_accepted' }, 202))
  await submit()
  expect(transport.mock.calls[2]?.[0]).toBe(resend)
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({ email: 'demo@example.test' })
})
