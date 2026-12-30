import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import RegistrationPage from './RegistrationPage.vue'
import RegistrationCaptcha from '@/components/agreement/RegistrationCaptcha.vue'

vi.mock('@/components/agreement/RegistrationCaptcha.vue', () => ({
  default: { name: 'RegistrationCaptcha', emits: ['proof'], template: '<div class="captcha" />' },
}))

enableAutoUnmount(afterEach)

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const registration = '/api/v1/auth/register'
const publicDocs = '/api/v1/legal/documents/public?language=ru'
const verify = '/api/v1/auth/email/verify'
const resend = '/api/v1/auth/email/verification/request'
const password = 'example test password'
const terms = {
  document_id: 'wotra.beta_terms', document_type: 'beta_terms', language: 'ru', revision: '1',
  title: 'Условия тестирования', content: 'Текст условий тестирования.', mandatory: true,
  requires_explicit_acceptance: true, accepted: false, content_checksum: 'a'.repeat(64),
}
const policy = { ...terms, document_id: 'wotra.privacy_policy', document_type: 'privacy_policy',
  title: 'Политика', content: 'Описание обработки данных.', mandatory: false, requires_explicit_acceptance: false }
const consent = { ...terms, document_id: 'wotra.personal_data_consent', document_type: 'personal_data_consent',
  title: 'Отдельное согласие', content: 'Условия обработки данных.', content_checksum: 'c'.repeat(64) }
const docs = (documents = [terms]) => json({ documents,
  missing_required_document_ids: documents.filter(item => item.mandatory).map(item => item.document_id) })
const confirmationForTerms = { document_id: terms.document_id, language: 'ru', revision: '1', content_checksum: terms.content_checksum }
const registrationNotice = 'Я принимаю пользовательское соглашение'

afterEach(() => {
  vi.restoreAllMocks()
  history.replaceState({}, '', '/')
})

async function page(mode: 'approval' | 'open' | 'closed', link?: string, documentResponse = docs()) {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  history.replaceState({}, '', link ?? '/register')
  const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({
    mode, registration_enabled: mode !== 'closed', requires_approval: mode === 'approval',
  }))
  if (!link && mode !== 'closed') transport.mockResolvedValueOnce(documentResponse)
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
  function verifyCaptcha() {
    wrapper.getComponent(RegistrationCaptcha).vm.$emit('proof', 'local-registration-proof')
  }
  async function accept() {
    verifyCaptcha()
    for (const field of wrapper.findAll('input[type=checkbox]')) await field.setValue(true)
  }
  return { wrapper, transport, submit, fill, accept, verifyCaptcha }
}

it('does not expose a form or send credentials when registration is closed', async () => {
  const { wrapper, submit, transport } = await page('closed')
  expect(wrapper.text()).toContain('только по приглашению')
  expect(wrapper.get('footer.public-legal-footer:last-child a[href="/legal/index.html"]').text()).toContain('Политика обработки')
  expect(wrapper.text()).not.toContain(registrationNotice)
  expect(wrapper.find('input').exists()).toBe(false)
  await submit()
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(['open', 'approval'] as const)('handles the complete %s registration and verification resend', async mode => {
  const { wrapper, transport, submit, fill, accept } = await page(mode)
  expect(transport.mock.calls[1]?.[0]).toBe(publicDocs)
  expect(transport.mock.calls[1]?.[1]).toMatchObject({ cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
  expect(wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
  expect(wrapper.get('footer.public-legal-footer').element).toBe(wrapper.element.lastElementChild)
  expect(wrapper.get('footer.public-legal-footer:last-child a[href="/legal/index.html"]').attributes('rel')).toBe('noopener noreferrer')
  expect(wrapper.get('.legal-document__content').text()).toBe(terms.content)
  expect(wrapper.get('button').text()).toBe(mode === 'open' ? 'Зарегистрироваться' : 'Подать заявку')
  expect(wrapper.find('.registration-terms').exists()).toBe(false)
  await fill()
  await accept()
  const confirmation = wrapper.findAll('input[type=password]')[1]!
  await confirmation.setValue('unmatched password')
  await submit()
  expect(wrapper.get('[role=alert]').text()).toContain('не совпадают')
  expect(transport).toHaveBeenCalledTimes(2)
  await confirmation.setValue(password)
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(transport.mock.calls[2]?.[0]).toBe(registration)
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({
    username: 'Writer', email: 'demo@example.test', password, captcha: 'local-registration-proof', language: 'ru', documents: [confirmationForTerms],
  })
  expect(wrapper.find('input[type=password]').exists()).toBe(false)
  expect(wrapper.text()).not.toContain(registrationNotice)
  expect(wrapper.get('[role=status]').text()).toContain('письмо')
  transport.mockResolvedValueOnce(json({ code: 'verification_request_accepted' }, 202))
  await submit()
  expect(transport.mock.calls[3]?.[0]).toBe(resend)
  expect(JSON.parse(String(transport.mock.calls[3]?.[1]?.body))).toEqual({ email: 'demo@example.test' })
})

it('offers one public link below the form and keeps the exact agreement available inline', async () => {
  const agreement = { ...terms, document_id: 'wotra.user_agreement', document_type: 'user_agreement', title: 'Соглашение' }
  const { wrapper } = await page('open', undefined, docs([policy, agreement]))
  expect(wrapper.findAll('form a')).toHaveLength(0)
  expect(wrapper.get('footer a').attributes('target')).toBe('_blank')
  expect(wrapper.findAll('details').every(item => !item.element.open)).toBe(true)
  expect(wrapper.findAll('summary').map(item => item.text())).toEqual([policy.title, agreement.title])
  expect(wrapper.findAll('input[type=checkbox]')).toHaveLength(1)
  expect(wrapper.get('input[type=checkbox]').element.closest('label')?.textContent?.trim()).toBe(registrationNotice)
  expect(wrapper.text().split(registrationNotice)).toHaveLength(2)
})

it('shows the policy for reading and requires independent confirmations before sending any credentials', async () => {
  const { wrapper, transport, submit, fill, verifyCaptcha } = await page('approval', undefined, docs([terms, policy, consent]))
  await fill()
  expect(wrapper.findAll('article')[1]!.text()).toContain(policy.content)
  expect(wrapper.findAll('article')[1]!.find('input').exists()).toBe(false)
  const checks = wrapper.findAll('input[type=checkbox]')
  expect(checks).toHaveLength(2)
  expect(wrapper.text()).toContain('Я принимаю условия тестирования')
  expect(wrapper.text()).toContain('Я даю согласие на обработку')
  await submit()
  await checks[0]!.setValue(true)
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await submit()
  expect(transport).toHaveBeenCalledTimes(2)
  await checks[1]!.setValue(true)
  verifyCaptcha()
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body)).documents).toEqual([
    confirmationForTerms,
    { ...confirmationForTerms, document_id: consent.document_id, content_checksum: consent.content_checksum },
  ])
})

it('reloads stale documents and discards all prior registration confirmations', async () => {
  const { wrapper, transport, submit, fill, accept } = await page('open')
  await fill()
  await accept()
  const updated = { ...terms, revision: '2', content_checksum: 'b'.repeat(64), content: 'Обновлённый документ.' }
  transport.mockResolvedValueOnce(json({ detail: { code: 'legal_document_version_changed' } }, 409))
    .mockResolvedValueOnce(docs([updated]))
  await submit()
  expect(transport.mock.calls[3]?.[0]).toBe(publicDocs)
  expect(wrapper.get('[role=alert]').text()).toContain('подтвердите его заново')
  expect(wrapper.get('.legal-document__content').text()).toBe(updated.content)
  expect(wrapper.get<HTMLInputElement>('input[type=checkbox]').element.checked).toBe(false)
  await submit()
  expect(transport).toHaveBeenCalledTimes(4)
  await accept()
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(JSON.parse(String(transport.mock.calls[4]?.[1]?.body)).documents).toEqual([
    { ...confirmationForTerms, revision: '2', content_checksum: updated.content_checksum },
  ])
})

it.each([docs([]), docs([terms, terms]), docs([{ ...terms, content: '' }]), json({}, 503)])(
  'blocks registration when documents are unavailable or malformed and permits a retry %#', async response => {
    const { wrapper, transport, submit, fill } = await page('open', undefined, response)
    await fill()
    await submit()
    expect(transport).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[role=alert]').text()).toContain('Не удалось загрузить документы')
    transport.mockResolvedValueOnce(docs())
    await wrapper.get('button[type=button]').trigger('click')
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('input[type=checkbox]').element.checked).toBe(false)
    expect(transport.mock.calls[2]?.[0]).toBe(publicDocs)
  })

it.each(['username_reserved', 'username_unavailable'])('lets the user correct a rejected login (%s)', async code => {
  const { wrapper, transport, submit, fill, accept, verifyCaptcha } = await page('open')
  await fill()
  await accept()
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
  expect(wrapper.get<HTMLInputElement>('input[type=checkbox]').element.checked).toBe(true)
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  verifyCaptcha()
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(JSON.parse(String(transport.mock.calls.at(-1)?.[1]?.body))).toEqual({
    username: 'AnotherWriter', email: 'demo@example.test', password,
    captcha: 'local-registration-proof', language: 'ru', documents: [confirmationForTerms],
  })
  expect(wrapper.get('[role=status]').text()).toContain('письмо')
})

it('closes the form when the server changes policy during sign-up', async () => {
  const { wrapper, transport, submit, fill, accept } = await page('open')
  await fill()
  await accept()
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
  expect(wrapper.text()).not.toContain(registrationNotice)
  expect(location.hash).toBe('')
  expect(wrapper.get('footer.public-legal-footer:last-child a').attributes('href')).toBe('/legal/index.html')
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

it('requires a new local CAPTCHA after a rejected proof without discarding the form', async () => {
  const { wrapper, transport, submit, fill, verifyCaptcha } = await page('open')
  await fill()
  await wrapper.get('input[type=checkbox]').setValue(true)
  await submit()
  expect(transport).toHaveBeenCalledTimes(2)
  verifyCaptcha()
  await flushPromises()
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeUndefined()
  transport.mockResolvedValueOnce(json({ detail: { code: 'invalid_captcha' } }, 422))
  await submit()
  expect(wrapper.get('[role=alert]').text()).toContain('проверку ещё раз')
  expect(wrapper.get<HTMLInputElement>('input[type=email]').element.value).toBe('demo@example.test')
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await submit()
  expect(transport).toHaveBeenCalledTimes(3)
  verifyCaptcha()
  transport.mockResolvedValueOnce(json({ code: 'registration_request_accepted' }, 202))
  await submit()
  expect(wrapper.findComponent(RegistrationCaptcha).exists()).toBe(false)
})
