// @vitest-environment-options {"url":"https://app.worta.ru/"}
import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { contentApi } from '@/api/content'
import { confirmationFor, type LegalDocument } from '@/api/legalDocuments'
import { settingsApi } from '@/api/settings'
import { diagnosticsAgreementId } from '@/content/bundledContent'
import { consentCopy } from '@/diagnostics/consentCopy'
import { consentRevision, initializeErrorReports, reportConsent, setReportConsent } from '@/diagnostics/reports'
import RegistrationPage from '@/pages/RegistrationPage.vue'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import CloudLegalDocuments from './CloudLegalDocuments.vue'
import RegistrationCaptcha from './RegistrationCaptcha.vue'
import UserAgreementGate from './UserAgreementGate.vue'

vi.mock('./RegistrationCaptcha.vue', () => ({
  default: { name: 'RegistrationCaptcha', emits: ['proof'], template: '<div />' },
}))

const terms: LegalDocument = {
  document_id: 'wotra.user_agreement', document_type: 'user_agreement', revision: '2026-12-30.4',
  language: 'ru', title: 'Соглашение', content: 'Текст соглашения.', content_checksum: 'a'.repeat(64),
  mandatory: true, requires_explicit_acceptance: true, accepted: false,
}
const policy: LegalDocument = { ...terms, document_id: 'wotra.privacy_policy', document_type: 'privacy_policy',
  title: 'Политика', mandatory: false, requires_explicit_acceptance: false, content_checksum: 'b'.repeat(64) }
const optional = '.optional-report-consent'
const checkbox = optional + ' input[type=checkbox]'
const grant = optional + ' .report-choices button:last-child'
const key = 'worta.diagnostics.consent'
const transport = vi.fn<typeof fetch>()
let pinia: ReturnType<typeof createPinia>

enableAutoUnmount(afterEach)
beforeEach(() => {
  vi.stubEnv('PROD', true)
  vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
  vi.stubGlobal('fetch', transport.mockReset())
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  })
  pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  initializeErrorReports('web')
})
afterEach(() => {
  initializeErrorReports('ios')
  delete window.__TAURI_INTERNALS__
  delete window.__NFPROGRESS_RUNTIME__
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function cloud() {
  return mount(CloudLegalDocuments, { global: { plugins: [pinia] }, props: { documents: [policy, terms] } })
}

it('offers the separate choice only for a valid current mandatory agreement and enabled build', async () => {
  const wrapper = cloud()
  expect(wrapper.find(checkbox).exists()).toBe(true)
  await wrapper.setProps({ readonly: true })
  expect(wrapper.find(optional).exists()).toBe(false)
  for (const document of [policy, { ...terms, revision: '2026-12-30.3' }, { ...terms, mandatory: false },
    { ...terms, content_checksum: '' }, { ...terms, document_type: 'beta_terms' as const }]) {
    await wrapper.setProps({ readonly: false, documents: [document] })
    expect(wrapper.find(optional).exists()).toBe(false)
  }
  vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
  initializeErrorReports('web')
  await wrapper.setProps({ documents: [terms] })
  expect(wrapper.find(optional).exists()).toBe(false)
  expect(wrapper.findAll('input[type=checkbox]')).toHaveLength(1)
})

it('requires a separate action with open terms, supports refusal and withdrawal, and never edits mandatory choices', async () => {
  const wrapper = cloud()
  expect(wrapper.element.lastElementChild).toBe(wrapper.get(optional).element)
  const check = wrapper.get<HTMLInputElement>(checkbox)
  expect(check.element.checked).toBe(false)
  expect(check.element.required).toBe(false)
  expect(check.element.name).toBe('')
  const details = wrapper.get<HTMLDetailsElement>(optional + ' details')
  expect(details.element.open).toBe(false)
  expect(wrapper.find(grant).exists()).toBe(false)
  await check.setValue(true)
  expect(details.element.open).toBe(true)
  expect(details.text()).toContain(consentCopy.ru.consent)
  expect(details.text()).toContain(consentCopy.ru.handling)
  expect(details.text()).toContain(consentRevision)
  expect(wrapper.get(grant).text()).toBe(consentCopy.ru.grant)
  expect(wrapper.findAll(optional + ' button').every(button => button.attributes('type') === 'button')).toBe(true)
  details.element.open = false
  await wrapper.get(grant).trigger('click')
  expect(reportConsent.value).toBe(false)
  details.element.open = true
  await wrapper.get(optional + ' .report-choices button:first-child').trigger('click')
  expect(check.element.checked).toBe(false)
  expect(window.localStorage.getItem(key)).toBeNull()
  await check.setValue(true)
  await wrapper.get(grant).trigger('click')
  expect(reportConsent.value).toBe(true)
  expect(wrapper.get(optional + ' [role=status]').text()).toBe(consentCopy.ru.on)
  expect(wrapper.find(checkbox).exists()).toBe(false)
  const other = cloud()
  expect(other.get(optional + ' button').text()).toBe(consentCopy.ru.withdraw)
  await other.get(optional + ' button').trigger('click')
  expect(window.localStorage.getItem(key)).toBeNull()
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  expect(other.emitted('update:modelValue')).toBeUndefined()
  expect(transport).not.toHaveBeenCalled()
})

it('discards drafts on language, document, activity and consent changes, including stale controls', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:page', component: { template: '<div />' } },
  ] })
  await router.push('/register')
  const wrapper = mount(CloudLegalDocuments, { global: { plugins: [pinia, router] }, props: { documents: [policy, terms] } })
  const locale = useLocaleStore(pinia)
  for (const { code } of SUPPORTED_LANGUAGES) {
    locale.language = code
    await nextTick()
    const check = wrapper.get<HTMLInputElement>(checkbox)
    expect(check.element.checked).toBe(false)
    expect(wrapper.get(optional + ' label').text()).toContain(consentCopy[code].label)
    expect(wrapper.get(optional + ' label').text()).toContain(consentCopy[code].optional)
    await check.setValue(true)
  }
  await wrapper.setProps({ documents: [policy, terms] })
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(true)
  const old = wrapper.get(grant)
  await wrapper.setProps({ documents: [{ ...policy, content_checksum: 'c'.repeat(64) }, terms] })
  await old.trigger('click')
  expect(reportConsent.value).toBe(false)
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
  await wrapper.get(checkbox).setValue(true)
  await wrapper.setProps({ disabled: true })
  expect(wrapper.get<HTMLInputElement>(checkbox).element.disabled).toBe(true)
  await wrapper.setProps({ disabled: false })
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
  await wrapper.get(checkbox).setValue(true)
  await router.push('/login')
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
  await wrapper.get(checkbox).setValue(true)
  window.dispatchEvent(new Event('pagehide'))
  await nextTick()
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
  await wrapper.get(checkbox).setValue(true)
  setReportConsent(true, 'ru')
  setReportConsent(false, 'ru')
  await nextTick()
  expect(wrapper.get<HTMLInputElement>(checkbox).element.checked).toBe(false)
})

it('allows retrying a failed withdrawal without depending on the registration form', async () => {
  setReportConsent(true, 'ru')
  const wrapper = cloud()
  vi.spyOn(window.localStorage, 'removeItem').mockImplementationOnce(() => { throw new Error('unavailable') })
  await wrapper.get(optional + ' button').trigger('click')
  expect(reportConsent.value).toBe(false)
  expect(wrapper.get(optional + ' [role=alert]').text()).toBe(consentCopy.ru.failed)
  await wrapper.get(optional + ' button').trigger('click')
  expect(window.localStorage.getItem(key)).toBeNull()
  expect(wrapper.find(optional + ' [role=alert]').exists()).toBe(false)
})

it.each(['refused', 'unconfirmed', 'granted'])('submits only mandatory documents when optional reporting is %s', async decision => {
  const json = (body: object) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  transport.mockResolvedValueOnce(json({ mode: 'open', registration_enabled: true }))
    .mockResolvedValueOnce(json({ documents: [policy, terms] }))
    .mockResolvedValueOnce(json({ code: 'registration_request_accepted' }))
  const wrapper = mount(RegistrationPage, { global: { plugins: [pinia], stubs: { RouterLink: true } } })
  await flushPromises()
  expect(wrapper.findAll('form')).toHaveLength(1)
  await wrapper.get(checkbox).setValue(true)
  if (decision === 'refused') await wrapper.get(optional + ' .report-choices button:first-child').trigger('click')
  if (decision === 'granted') await wrapper.get(grant).trigger('click')
  expect(reportConsent.value).toBe(decision === 'granted')
  await wrapper.get('input[autocomplete=username]').setValue('Writer')
  await wrapper.get('input[type=email]').setValue('demo@example.test')
  for (const input of wrapper.findAll('input[type=password]')) await input.setValue('example test password')
  wrapper.getComponent(RegistrationCaptcha).vm.$emit('proof', 'local-proof')
  await nextTick()
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await wrapper.get('.legal-document__confirmation input').setValue(true)
  expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeUndefined()
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(transport).toHaveBeenCalledTimes(3)
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({
    username: 'Writer', email: 'demo@example.test', password: 'example test password',
    language: 'ru', documents: [confirmationFor(terms)], captcha: 'local-proof',
  })
  expect(reportConsent.value).toBe(decision === 'granted')
  if (decision !== 'granted') expect(window.localStorage.getItem(key)).toBeNull()
})

it.each(['worta-desktop-2026-12-30.1', diagnosticsAgreementId])('keeps acceptance independent for Desktop %s', async id => {
  window.__TAURI_INTERNALS__ = {}
  window.__NFPROGRESS_RUNTIME__ = { development: false, testProfile: false, architecture: 'aarch64', version: '6.1.1' }
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Macintosh')
  initializeErrorReports('tauri')
  vi.spyOn(contentApi, 'agreement').mockResolvedValue({ id, language: 'ru', html: '<p>worta</p>' })
  const accept = vi.spyOn(settingsApi, 'acceptUserAgreement').mockResolvedValue({
    platform: 'desktop', values: { user_agreement: true }, editable_keys: [],
    capabilities: { local_file_sync: true, background_file_sync: true, native_updates: true, remote_api: false },
  })
  const wrapper = mount(UserAgreementGate, { global: { plugins: [pinia] } })
  await flushPromises()
  expect(wrapper.find(checkbox).exists()).toBe(id === diagnosticsAgreementId)
  if (id === diagnosticsAgreementId) await wrapper.get(checkbox).setValue(true)
  const proceed = wrapper.get('.agreement-actions button:last-child')
  expect(proceed.attributes('disabled')).toBeDefined()
  await wrapper.get('.agreement-confirmation input').setValue(true)
  await proceed.trigger('click')
  await flushPromises()
  expect(accept).toHaveBeenCalledExactlyOnceWith(id)
  expect(wrapper.emitted('accepted')).toHaveLength(1)
  expect(reportConsent.value).toBe(false)
})
