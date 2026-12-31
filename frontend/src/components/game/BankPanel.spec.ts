import { createPinia } from 'pinia'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { contentApi } from '@/api/content'
import golden from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameBase } from '@/cloud/gameCodec'
import BrowserAccountGameRead from '@/components/settings/BrowserAccountGameRead.vue'
import { bundledLocale } from '@/content/bundledContent'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import { gameStateFixture } from '@/test/gameFixtures'
import type { BankCredit, BankDeposit, BankState } from '@/types/game'
import AwardsBankPanel from './AwardsBankPanel.vue'

const credit: BankCredit = {
  principal: 200, remaining: 125, daily_payment: 10, interest_rate: 2, interest: 25, total: 225,
  paid_amount: 100, status: 'OK', opened_at: null, return_date: null, overdue_days: 2,
}
const deposit: BankDeposit = {
  principal: 300, interest: 25, available_interest: 15, interest_rate: 1, total: 325,
  allow_interest_withdrawal: true, status: 'OK', opened_at: null, return_date: '2027-01-23',
}

function render(changes: Partial<BankState> = {}) {
  const pinia = createPinia()
  const locale = useLocaleStore(pinia)
  locale.language = 'ru'
  const wrapper = mount(AwardsBankPanel, {
    props: { view: 'bank', awards: { items: [] }, bank: { ...gameStateFixture().bank, ...changes }, busy: false, preview: null },
    global: { plugins: [pinia], stubs: { IonIcon: true } },
  })
  return { wrapper, locale }
}

enableAutoUnmount(afterEach)
afterEach(() => { vi.restoreAllMocks() })

describe('game bank', () => {
  it('localizes the shared controls and displays only the supplied rates and limits', async () => {
    vi.spyOn(contentApi, 'locale').mockImplementation(async language => bundledLocale(language))
    const { wrapper, locale } = render({ credit_limit: 12345, deposit_rate: 1.234 })
    expect(wrapper.findAll('#rewards-bank-title')).toHaveLength(1)
    const safe = wrapper.get('.bank-hero img')
    expect(safe.attributes('src')).toContain('bank-safe.webp')
    expect(safe.attributes('alt')).toBe('')
    for (const { code } of SUPPORTED_LANGUAGES) {
      await locale.setLanguage(code)
      expect(wrapper.get('#rewards-bank-title').text()).toBe(locale.translate('Банк'))
      expect(wrapper.text()).not.toContain(locale.translate('Личные цели и экономика'))
      expect(wrapper.get('.process-button').text()).toBe(locale.translate('Проверить банковские события'))
      expect(wrapper.findAll('.bank-summary dd').map(item => item.text())).toEqual([
        '500', locale.formatNumber(12345), '3%', locale.formatNumber(1.234, 3) + '%',
      ])
      expect(wrapper.findAll('fieldset label').map(item => item.text())).toEqual([
        locale.translate('Вклад'), locale.translate('Кредит'),
      ])
    }
    await wrapper.setProps({ bank: { credit_score: null, deposit: null, credit: null } })
    expect(wrapper.findAll('.bank-summary dd').every(item => item.text() === '—')).toBe(true)
    await wrapper.setProps({ bank: undefined })
    expect(wrapper.get('.panel-heading').text()).toBe(locale.translate('Банк'))
  })

  it('keeps deposit selected by default and passes the entered values and interest flag through the original commands', async () => {
    const { wrapper } = render()
    const form = wrapper.get('.bank-form')
    const products = form.findAll<HTMLInputElement>('input[type=radio]')
    expect(products.map(input => input.element.checked)).toEqual([true, false])
    expect(products[0]!.element.name).toBe(products[1]!.element.name)
    const [amount, days] = form.findAll('input[type=number]')
    await amount!.setValue(120.5)
    await days!.setValue(12)
    await form.get('input[type=checkbox]').setValue(true)
    await form.get('button[type=button]').trigger('click')
    expect(wrapper.emitted('previewBank')).toEqual([[{
      product_type: 'deposit', amount: 120.5, days: 12, allow_interest_withdrawal: true,
    }]])
    await wrapper.setProps({ preview: { amount: 120.5, rate: 1, interest: 12, total: 132.5 } })
    expect(wrapper.findAll('.preview-card dd').map(item => item.text())).toEqual(['120,5', '1%', '12', '132,5'])
    await form.trigger('submit')
    expect(wrapper.emitted('openDeposit')).toEqual([[120.5, 12, true]])
    await products[1]!.setValue(true)
    expect(form.find('input[type=checkbox]').exists()).toBe(false)
    expect(wrapper.find('.preview-card').exists()).toBe(false)
    await form.get('button[type=button]').trigger('click')
    expect(wrapper.emitted('previewBank')?.[1]).toEqual([{
      product_type: 'credit', amount: 120.5, days: 12, allow_interest_withdrawal: false,
    }])
    await form.trigger('submit')
    expect(wrapper.emitted('openCredit')).toEqual([[120.5, 12]])
    await days!.setValue(3651)
    await wrapper.setProps({ preview: { amount: 120.5, rate: 3, interest: 10, total: 130.5 } })
    expect(wrapper.find('.preview-card').exists()).toBe(false)
    expect(form.findAll<HTMLButtonElement>('button').every(button => button.element.disabled)).toBe(true)
    await wrapper.get('.process-button').trigger('click')
    expect(wrapper.emitted('processBank')).toHaveLength(1)
  })

  it('never preselects a loan if only a loan is available and prevents actions during a command', async () => {
    const { wrapper } = render({ deposit, can_open_deposit: false })
    expect(wrapper.findAll('.product-card')).toHaveLength(1)
    const option = wrapper.get<HTMLInputElement>('input[value=deposit]')
    expect(option.element.disabled).toBe(true)
    expect(option.element.checked).toBe(true)
    expect(wrapper.get<HTMLButtonElement>('.bank-form [type=submit]').element.disabled).toBe(true)
    await wrapper.get('.bank-form').trigger('submit')
    expect(wrapper.emitted('openDeposit')).toBeUndefined()
    await wrapper.get('input[value=credit]').setValue(true)
    expect(wrapper.get<HTMLButtonElement>('.bank-form [type=submit]').element.disabled).toBe(false)
    await wrapper.setProps({ busy: true })
    await wrapper.get('.bank-form').trigger('submit')
    expect(wrapper.emitted('openCredit')).toBeUndefined()
    expect(wrapper.findAll<HTMLButtonElement>('button').every(button => button.element.disabled)).toBe(true)
  })

  it('keeps both active contracts actionable and requires confirmation for early exit or full repayment', async () => {
    const { wrapper } = render({ credit, deposit, can_open_credit: false, can_open_deposit: false })
    expect(wrapper.find('.bank-form').exists()).toBe(false)
    expect(wrapper.findAll('.product-card')).toHaveLength(2)
    const action = (label: string) => wrapper.findAll('.product-card button').find(button => button.text() === label)!
    expect(wrapper.get('.credit .overdue dd').text()).toBe('2')
    await wrapper.get('.credit input').setValue(35)
    expect(wrapper.get<HTMLInputElement>('.deposit input').element.value).toBe('50')
    await action('Погасить частично').trigger('click')
    expect(wrapper.emitted('partialRepay')).toEqual([[35]])
    await action('Внести платёж').trigger('click')
    expect(wrapper.emitted('payCredit')).toHaveLength(1)
    await wrapper.get('.deposit input').setValue(45)
    expect(wrapper.get<HTMLInputElement>('.credit input').element.value).toBe('35')
    await action('Пополнить').trigger('click')
    expect(wrapper.emitted('topUpDeposit')).toEqual([[45]])
    await action('Вывести проценты').trigger('click')
    expect(wrapper.emitted('withdrawInterest')).toHaveLength(1)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await action('Забрать в срок').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    await action('Погасить полностью').trigger('click')
    await action('Забрать досрочно').trigger('click')
    expect(wrapper.emitted('repayCredit')).toBeUndefined()
    expect(wrapper.emitted('withdrawDeposit')).toEqual([[false]])
    confirm.mockReturnValue(true)
    await action('Погасить полностью').trigger('click')
    await action('Забрать досрочно').trigger('click')
    expect(wrapper.emitted('repayCredit')).toHaveLength(1)
    expect(wrapper.emitted('withdrawDeposit')).toEqual([[false], [true]])
  })

  it('keeps legacy deposits withdrawal-only', () => {
    const { wrapper } = render({ deposit: { ...deposit, legacy: true, allow_interest_withdrawal: false } })
    expect(wrapper.find('form, input').exists()).toBe(false)
    expect(wrapper.findAll('.product-card button').map(item => item.text())).toEqual(['Забрать в срок', 'Забрать досрочно'])
  })

  it('uses the same panel and original amounts in tenths in the Web adapter', async () => {
    const event = golden.examples.find(example => example.name === 'account-genesis')!.event
    if (event.action.kind !== 'genesis' || !event.action.base || !('coins' in event.action.base)) throw Error('fixture')
    const value = structuredClone(event.action.base) as AccountGameBase
    value.coins = '250.000000'
    const wrapper = mount(BrowserAccountGameRead, {
      props: { view: 'bank', value, bankWritable: true },
      global: { plugins: [createPinia()], stubs: { IonIcon: true } },
    })
    expect(wrapper.findComponent(AwardsBankPanel).exists()).toBe(true)
    await wrapper.get('.bank-form input[type=number]').setValue(105.4)
    await wrapper.get('.bank-form button[type=button]').trigger('click')
    expect(wrapper.findAll('.preview-card dd')).toHaveLength(4)
    expect(wrapper.emitted('bank')).toBeUndefined()
    await wrapper.get('.bank-form').trigger('submit')
    expect(wrapper.emitted('bank')).toEqual([[{ kind: 'bank', operation: 'deposit', tenths: 1054, days: 7, flag: false }]])
  })
})
