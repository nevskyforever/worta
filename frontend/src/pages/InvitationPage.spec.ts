import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { ApiError } from '@/api/client'
import { useLocaleStore } from '@/stores/locale'

const api = vi.hoisted(() => ({ documents: vi.fn(), accept: vi.fn(), available: vi.fn() }))
vi.mock('@/api/invitations', () => ({ invitationApi: api }))
vi.mock('vue-router', () => ({ RouterLink: { props: ['to'], template: '<a :href="to.name"><slot /></a>' } }))
vi.mock('qrcode', () => ({ toCanvas: vi.fn() }))
import InvitationPage from './InvitationPage.vue'

function document(id: string, title: string, content: string, revision = '1') {
  return {
    document_id: id,
    document_type: id.includes('beta') ? 'beta_terms' : 'privacy_policy',
    revision,
    content_checksum: revision.repeat(64).slice(0, 64),
    language: 'ru',
    title,
    content,
    mandatory: true,
    requires_explicit_acceptance: true,
    accepted: false,
  }
}

const current = {
  documents: [
    document('wotra.beta_terms', 'Закрытое тестирование WORTA', 'Возможны ошибки, проблемы с синхронизацией, повреждение или потеря данных.'),
    document('wotra.privacy_policy', 'Политика конфиденциальности', 'Проверяемый текст политики.'),
  ],
  missing_required_document_ids: ['wotra.beta_terms', 'wotra.privacy_policy'],
}

function ruPinia() {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return pinia
}

beforeEach(() => {
  api.available.mockReset().mockResolvedValue({ available: true })
  api.documents.mockReset().mockResolvedValue(current)
  api.accept.mockReset().mockResolvedValue({ code: 'invitation_accepted', username: 'Writer' })
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() },
  })
  window.history.replaceState({}, '', '/invite#token=iv1.synthetic.secret')
})

it('shows every required document before activation and keeps the token out of storage', async () => {
  const pinia = ruPinia()
  const setItem = vi.spyOn(window.localStorage, 'setItem')
  const wrapper = mount(InvitationPage, { global: { plugins: [pinia] } })
  await flushPromises()
  expect(window.location.hash).toBe('')
  expect(wrapper.findAll('a[href="/legal/index.html"]')).toHaveLength(1)
  expect(wrapper.get('footer.public-legal-footer').element).toBe(wrapper.element.lastElementChild)
  expect(wrapper.get('footer.public-legal-footer:last-child a[href="/legal/index.html"]').attributes('rel')).toBe('noopener noreferrer')
  expect(api.documents).toHaveBeenCalledWith('iv1.synthetic.secret', 'ru')
  expect(wrapper.text()).toContain('Закрытое тестирование WORTA')
  expect(wrapper.text()).toContain('повреждение или потеря данных')
  expect(wrapper.text()).toContain('Политика конфиденциальности')
  const checkboxes = wrapper.findAll('input[type="checkbox"]')
  expect(checkboxes).toHaveLength(2)
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await checkboxes[0]!.setValue(true)
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await checkboxes[1]!.setValue(true)
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  expect(setItem).not.toHaveBeenCalled()
  setItem.mockRestore()
  wrapper.unmount()
})

it('clears password fields and sends exact server versions only after confirmations', async () => {
  const pinia = ruPinia()
  const wrapper = mount(InvitationPage, { global: { plugins: [pinia] } })
  await flushPromises()
  for (const checkbox of wrapper.findAll('input[type="checkbox"]')) await checkbox.setValue(true)
  const inputs = wrapper.findAll('input[type="password"]')
  await inputs[0]!.setValue('synthetic long password')
  await inputs[1]!.setValue('synthetic long password')
  await wrapper.get('form').trigger('submit')
  expect((inputs[0]!.element as HTMLInputElement).value).toBe('')
  expect((inputs[1]!.element as HTMLInputElement).value).toBe('')
  await flushPromises()
  expect(api.accept).toHaveBeenCalledWith(
    'iv1.synthetic.secret', 'synthetic long password', 'ru',
    current.documents.map(({ document_id, revision, content_checksum, language }) => ({
      document_id, revision, content_checksum, language,
    })), {},
  )
  expect(wrapper.text()).toContain('Аккаунт готов')
  expect(wrapper.find('form').exists()).toBe(false)
  wrapper.unmount()
})

it('reloads a changed revision and requires a new confirmation', async () => {
  const changed = {
    documents: [document('wotra.beta_terms', 'Закрытое тестирование WORTA', 'Новый текст.', '2')],
    missing_required_document_ids: ['wotra.beta_terms'],
  }
  api.accept.mockRejectedValueOnce(new ApiError(409, 'legal_document_version_changed', 'changed'))
  api.documents.mockResolvedValueOnce(current).mockResolvedValueOnce(changed)
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  for (const checkbox of wrapper.findAll('input[type="checkbox"]')) await checkbox.setValue(true)
  const inputs = wrapper.findAll('input[type="password"]')
  await inputs[0]!.setValue('synthetic long password')
  await inputs[1]!.setValue('synthetic long password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.documents).toHaveBeenCalledTimes(2)
  expect(wrapper.text()).toContain('Новый текст')
  expect(wrapper.text()).toContain('подтвердите его заново')
  expect((wrapper.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false)
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  wrapper.unmount()
})

it('keeps an in-memory invitation available for retry after a network failure', async () => {
  api.accept.mockRejectedValueOnce(new ApiError(0, 'network_error', 'offline'))
    .mockResolvedValueOnce({ code: 'invitation_accepted', username: 'Writer' })
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  for (const checkbox of wrapper.findAll('input[type="checkbox"]')) await checkbox.setValue(true)
  let inputs = wrapper.findAll('input[type="password"]')
  await inputs[0]!.setValue('synthetic long password')
  await inputs[1]!.setValue('synthetic long password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Данные не изменены')
  inputs = wrapper.findAll('input[type="password"]')
  await inputs[0]!.setValue('synthetic long password')
  await inputs[1]!.setValue('synthetic long password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.accept).toHaveBeenCalledTimes(2)
  expect(wrapper.text()).toContain('Аккаунт готов')
  wrapper.unmount()
})

it('refuses a missing invitation token', async () => {
  window.history.replaceState({}, '', '/invite')
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await nextTick()
  expect(wrapper.find('form').exists()).toBe(false)
  expect(wrapper.find('[role="alert"]').exists()).toBe(true)
  expect(api.documents).not.toHaveBeenCalled()
  expect(api.accept).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('preserves assigned names in old invitations and does not check them again', async () => {
  api.documents.mockResolvedValueOnce({ ...current, username: 'Writer' })
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  const username = wrapper.get<HTMLInputElement>('[name="username"]')
  expect(username.element.readOnly).toBe(true)
  expect(username.element.value).toBe('Writer')
  expect(api.available).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('keeps a proposed login local until confirmation and cancels pending checks on withdrawal', async () => {
  api.documents.mockResolvedValueOnce({ ...current, username: null })
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  vi.useFakeTimers()
  try {
    const name = wrapper.get('[name=username]')
    await name.setValue('Writer')
    const checks = wrapper.findAll('input[type=checkbox]')
    await checks[0]!.setValue(true)
    await vi.advanceTimersByTimeAsync(450)
    expect(api.available).not.toHaveBeenCalled()
    await checks[1]!.setValue(true)
    await vi.advanceTimersByTimeAsync(450)
    expect(api.available).toHaveBeenCalledOnce()
    await name.setValue('Draft')
    await checks[0]!.setValue(false)
    await vi.advanceTimersByTimeAsync(450)
    expect(api.available).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers(); wrapper.unmount() }
})

it('checks the chosen login and requires an authenticator code for an administrator', async () => {
  const totp = { uri: 'otpauth://totp/worta?secret=EXAMPLE', challenge: 'test-challenge' }
  api.documents.mockResolvedValueOnce({ ...current, username: null, email: 'admin@example.org', admin_level: 1, totp })
  api.available.mockResolvedValueOnce({ available: false })
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  expect(wrapper.text()).toContain('admin@example.org')
  expect(wrapper.find('canvas').exists()).toBe(true)
  for (const checkbox of wrapper.findAll('input[type="checkbox"]')) await checkbox.setValue(true)
  const name = wrapper.get('[name="username"]')
  vi.useFakeTimers()
  try {
    await name.setValue('Taken')
    await vi.advanceTimersByTimeAsync(450)
    expect(api.available).toHaveBeenCalledWith('iv1.synthetic.secret', 'Taken')
    expect(name.attributes('aria-invalid')).toBe('true')
    expect(wrapper.get('#invitation-name-state').text()).toBe('Выберите другой логин')
    await name.setValue('Writer')
    await vi.advanceTimersByTimeAsync(450)
    expect(name.attributes('aria-invalid')).toBe('false')
    expect(wrapper.text()).toContain('Логин свободен')
  } finally { vi.useRealTimers() }
  for (const field of wrapper.findAll('input[type="password"]')) await field.setValue('synthetic long password')
  const otp = wrapper.get('[autocomplete="one-time-code"]')
  await otp.setValue('12345')
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  await wrapper.get('form').trigger('submit')
  expect(api.accept).not.toHaveBeenCalled()
  await otp.setValue('123456')
  expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(api.accept.mock.calls[0]?.[4]).toEqual({ username: 'Writer', challenge: 'test-challenge', code: '123456' })
  expect(wrapper.find('canvas').exists()).toBe(false)
  expect(wrapper.html()).not.toContain('EXAMPLE')
  expect(wrapper.get('a').attributes('href')).toBe('admin-login')
  expect(window.localStorage.setItem).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('refuses to activate an admin without enrollment details', async () => {
  api.documents.mockResolvedValueOnce({ ...current, username: null, admin_level: 2, totp: null })
  const wrapper = mount(InvitationPage, { global: { plugins: [ruPinia()] } })
  await flushPromises()
  expect(wrapper.find('form').exists()).toBe(false)
  expect(wrapper.find('[role="alert"]').exists()).toBe(true)
  expect(api.accept).not.toHaveBeenCalled()
  wrapper.unmount()
})
