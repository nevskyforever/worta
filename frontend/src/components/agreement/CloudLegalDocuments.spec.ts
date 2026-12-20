import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import type { LegalDocument } from '@/api/legalDocuments'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import CloudLegalDocuments from './CloudLegalDocuments.vue'
import PublicLegalLink from './PublicLegalLink.vue'
import { cloudLegalCopy } from './cloudLegalCopy'

const agreement: LegalDocument = {
  document_id: 'wotra.user_agreement', document_type: 'user_agreement', language: 'ru', revision: 'v1',
  title: 'Пользовательское соглашение', content: 'Текст <i>документа</i>.', content_checksum: 'a'.repeat(64),
  mandatory: true, requires_explicit_acceptance: true, accepted: false,
}

it.each(SUPPORTED_LANGUAGES)('localizes controls in $code while preserving the original text and language', ({ code }) => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = code
  const global = { plugins: [pinia] }
  const link = mount(PublicLegalLink, { global })
  expect(link.get('a[href="/legal/index.html"]').text()).toBe(cloudLegalCopy[code].link)
  expect(link.attributes('target')).toBe('_blank')
  expect(link.attributes('rel')).toBe('noopener noreferrer')
  const wrapper = mount(CloudLegalDocuments, { global, props: { documents: [agreement] } })
  expect(wrapper.get('.legal-document__content').text()).toBe(agreement.content)
  expect(wrapper.get('.legal-document__content').attributes('lang')).toBe('ru')
  expect(wrapper.find('i').exists()).toBe(false)
  expect(wrapper.get('label').text()).toBe(cloudLegalCopy[code].user_agreement)
  expect(wrapper.text()).toContain(cloudLegalCopy[code].revision)
  if (code !== 'ru') expect(wrapper.get('label').text()).not.toMatch(/[а-яё]/i)
  wrapper.unmount()
  link.unmount()
})

it('allows reading terms outside the confirmation flow without accepting them', () => {
  const wrapper = mount(CloudLegalDocuments, { global: { plugins: [createPinia()] },
    props: { documents: [agreement], readonly: true } })
  expect(wrapper.get('details').attributes('open')).toBeDefined()
  expect(wrapper.text()).toContain(agreement.content)
  expect(wrapper.find('input').exists()).toBe(false)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  wrapper.unmount()
})
