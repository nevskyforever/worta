import { createPinia } from 'pinia'
import { DOMWrapper, enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { LegalDocument } from '@/api/legalDocuments'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import CloudLegalReviewDialog from './CloudLegalReviewDialog.vue'
import { cloudLegalCopy } from './cloudLegalCopy'

const terms: LegalDocument = {
  document_id: 'wotra.user_agreement', document_type: 'user_agreement', language: 'ru', revision: '1',
  title: 'Пользовательское соглашение', content: 'Текст <i>документа</i>.', content_checksum: 'a'.repeat(64),
  mandatory: true, requires_explicit_acceptance: true, accepted: false,
}
const policy: LegalDocument = {
  ...terms, document_id: 'wotra.privacy_policy', document_type: 'privacy_policy', title: 'Политика',
  content: 'Начало\nПоследний абзац', content_checksum: 'b'.repeat(64), mandatory: false, requires_explicit_acceptance: false,
}

enableAutoUnmount(afterEach)
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})
afterEach(() => { vi.unstubAllGlobals() })

function open(documents = [terms, policy]) {
  const pinia = createPinia()
  const locale = useLocaleStore(pinia)
  locale.language = 'ru'
  const wrapper = mount(CloudLegalReviewDialog, {
    props: { documents, busy: false },
    global: { plugins: [pinia], stubs: { IonIcon: true, IonSpinner: true } },
  })
  const dialog = new DOMWrapper(document.querySelector<HTMLDialogElement>('dialog.legal-review[open]')!)
  return { wrapper, dialog, locale }
}

it('focuses and returns from a single modal, navigates the full texts and keeps the checks in the footer', async () => {
  const opener = document.body.appendChild(document.createElement('button'))
  opener.focus()
  const { wrapper, dialog } = open()
  expect(dialog.attributes('aria-modal')).toBe('true')
  expect(document.activeElement).toBe(dialog.get('h2').element)
  expect(dialog.attributes('aria-labelledby')).toBe(dialog.get('h2').attributes('id'))
  const tabs = dialog.findAll('[role=tab]')
  const panels = dialog.findAll('[role=tabpanel]')
  const input = dialog.get<HTMLInputElement>('form input')
  expect(panels).toHaveLength(2)
  expect(panels[0]!.text()).toContain(terms.content)
  expect(dialog.find('i').exists()).toBe(false)
  expect(dialog.findAll('form input')).toHaveLength(1)
  expect(dialog.find('[role=tabpanel] input').exists()).toBe(false)
  await input.setValue(true)
  expect(dialog.get('form input').element).toBe(input.element)
  for (const [key, index] of [['ArrowLeft', 1], ['ArrowRight', 0], ['End', 1], ['Home', 0]] as const) {
    await dialog.get('[role=tab][aria-selected=true]').trigger('keydown', { key })
    expect(document.activeElement).toBe(tabs[index]!.element)
    expect(tabs[index]!.attributes('aria-selected')).toBe('true')
    expect(tabs[index]!.attributes('aria-controls')).toBe(panels[index]!.attributes('id'))
    expect(panels[index]!.attributes('hidden')).toBeUndefined()
    expect(panels[1 - index]!.attributes('hidden')).toBeDefined()
    expect(input.element.checked).toBe(true)
  }
  await dialog.trigger('cancel')
  expect(wrapper.emitted('close')).toHaveLength(1)
  expect(wrapper.emitted('accept')).toBeUndefined()
  wrapper.unmount()
  expect(document.activeElement).toBe(opener)
  opener.remove()
})

it('preserves checks on Web re-render but resets on changed terms and refuses to submit or close while busy', async () => {
  const { wrapper, dialog } = open()
  const checkbox = () => dialog.get<HTMLInputElement>('form input')
  await checkbox().setValue(true)
  await wrapper.setProps({ documents: [{ ...terms }, { ...policy }] })
  expect(checkbox().element.checked).toBe(true)
  await wrapper.setProps({ busy: true })
  expect(checkbox().element.disabled).toBe(true)
  await dialog.get('form').trigger('submit')
  await dialog.trigger('cancel')
  expect(wrapper.emitted('accept')).toBeUndefined()
  expect(wrapper.emitted('close')).toBeUndefined()
  await wrapper.setProps({ busy: false, documents: [{ ...terms, content_checksum: 'c'.repeat(64) }, policy] })
  expect(checkbox().element.checked).toBe(false)
  await checkbox().setValue(true)
  await dialog.get('form').trigger('submit')
  expect(wrapper.emitted('accept')).toEqual([[{ [terms.document_id]: true }]])
})

it.each([[], [terms, terms], [{ ...terms, content: ' ' }], [policy], [{ ...terms, requires_explicit_acceptance: false }]]
  .map(documents => ({ documents })))('does not confirm unavailable, duplicate or invalid terms %#', async ({ documents }) => {
  const { wrapper, dialog } = open(documents)
  expect(dialog.get('[role=alert]').text()).toBe(cloudLegalCopy.ru.unavailable)
  expect(dialog.find('button[type=submit]').exists()).toBe(false)
  expect(dialog.find('input').exists()).toBe(false)
  await dialog.get('form').trigger('submit')
  expect(wrapper.emitted('accept')).toBeUndefined()
})

it.each(SUPPORTED_LANGUAGES)('uses the compact picker in $code, preserving original text, language and active controls', async ({ code }) => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const { dialog, locale } = open()
  locale.language = code
  await nextTick()
  expect(dialog.get('h2').text()).toBe(cloudLegalCopy[code].title)
  expect(dialog.get('form button[type=submit]').text()).toBe(cloudLegalCopy[code].submit)
  expect(dialog.get('form label').text()).toBe(cloudLegalCopy[code].user_agreement)
  expect(dialog.find('[role=tablist]').exists()).toBe(false)
  await dialog.get('select').setValue('1')
  const visible = dialog.get('section:not([hidden])')
  expect(visible.get('h3').text()).toBe(policy.title)
  expect(visible.get('.legal-document__content').attributes('lang')).toBe('ru')
  expect(visible.get('.legal-document__content').text()).toBe(policy.content)
  expect(dialog.get('form input').attributes('disabled')).toBeUndefined()
})
