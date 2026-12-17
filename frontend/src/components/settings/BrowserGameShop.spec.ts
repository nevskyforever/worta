import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import fixtures from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameBase } from '@/cloud/gameCodec'
import CreditConfirmDialog from '@/components/game/CreditConfirmDialog.vue'
import ShoppingCart from '@/components/game/ShoppingCart.vue'
import { shopCatalog } from '@/platform/web/onlineGame'
import BrowserGameShop from './BrowserGameShop.vue'

function setup() {
  const genesis = fixtures.examples.find(example => example.name === 'account-genesis')!.event
  const state = structuredClone(genesis.action.base) as AccountGameBase
  state.level = 3
  state.coins = '100.000000'
  state.inventory = []
  const trade = vi.fn().mockResolvedValue(true)
  const borrow = vi.fn().mockResolvedValue(false)
  const wrapper = mount(BrowserGameShop, {
    props: {
      state, trade, borrow, view: 'shop', bankWritable: true, consumablesWritable: true,
      busy: false, failed: false,
    },
    global: { plugins: [createPinia()], stubs: { CreditConfirmDialog: true, IonIcon: true } },
  })
  return { wrapper, state, trade, borrow }
}

describe('Web game shop', () => {
  it('only submits after an explicit confirmation, with the selected canonical item and count', async () => {
    const { wrapper, trade } = setup()
    await wrapper.get('.item-details').trigger('click')
    expect(trade).not.toHaveBeenCalled()
    await wrapper.get('#item-count').setValue('2')
    await wrapper.get('.purchase-confirm__actions button:last-child').trigger('click')
    expect(trade).toHaveBeenCalledExactlyOnceWith(0, 'buy', 2)
    expect(wrapper.find('.game-detail').exists()).toBe(false)
  })

  it('shows credit separately, never buys on a rejected loan and never offers credit for lottery tickets', async () => {
    const { wrapper, state, trade, borrow } = setup()
    await wrapper.setProps({ state: { ...state, coins: '20.000000' } })
    await wrapper.get('.item-details').trigger('click')
    await wrapper.get('.purchase-confirm__actions button:last-child').trigger('click')
    expect(wrapper.find('.game-detail').exists()).toBe(false)
    expect(borrow).not.toHaveBeenCalled()
    const dialog = wrapper.getComponent(CreditConfirmDialog)
    expect(dialog.props('amount')).toBe(9)
    dialog.vm.$emit('confirm')
    await flushPromises()
    expect(borrow).toHaveBeenCalledExactlyOnceWith(90, 30)
    expect(trade).not.toHaveBeenCalled()
    await wrapper.findAll('.item-category')[1]!.trigger('click')
    await wrapper.findAll('.item-details').find(button => button.text().includes('Лотерейный билет'))!.trigger('click')
    expect(wrapper.get('.purchase-confirm__actions button:last-child').attributes('disabled')).toBeDefined()
  })

  it('purchases only after the accepted loan has updated the account balance', async () => {
    const { wrapper, state, trade, borrow } = setup()
    await wrapper.setProps({ state: { ...state, coins: '20.000000' } })
    borrow.mockImplementationOnce(async () => {
      expect(trade).not.toHaveBeenCalled()
      await wrapper.setProps({ state: { ...state, coins: '29.000000' } })
      return true
    })
    await wrapper.get('.item-details').trigger('click')
    await wrapper.get('.purchase-confirm__actions button:last-child').trigger('click')
    wrapper.getComponent(CreditConfirmDialog).vm.$emit('confirm')
    await flushPromises()
    expect(borrow).toHaveBeenCalledExactlyOnceWith(90, 30)
    expect(trade).toHaveBeenCalledExactlyOnceWith(0, 'buy', 1)
  })

  it('uses the exact potion description instead of the legacy generic bonus', async () => {
    const { wrapper } = setup()
    await wrapper.get('.item-details[value="Искра вдохновения"]').trigger('click')
    expect(wrapper.get('.game-detail').text()).toContain('Восстанавливает 10 вдохновения.')
    expect(wrapper.get('.game-detail').text()).not.toContain('Восстанавливает 25 вдохновения')
  })

  it('shows perfume pyramids, level gates and the one-bottle limit in the shared shop', async () => {
    const { wrapper, state } = setup()
    const key = 'Ласточкина полночь'
    await wrapper.findAll('.item-category')[2]!.trigger('click')
    expect(wrapper.findAll('.item-details')).toHaveLength(29)
    const card = () => wrapper.get('.item-details[value="' + key + '"]')
    expect(wrapper.get('.item-details[value="Маки в эпилоге"]').text()).toContain('Уровень 27')
    await wrapper.setProps({ state: { ...state, inventory: [{ category: 'Парфюм', item_id: key, count: 1 }] } })
    expect(card().text()).toContain('Лимит')
    await card().trigger('click')
    expect(wrapper.get('.item-description').text().split('\n')).toEqual([
      'Верхние ноты — можжевельник, горький лимон.',
      'Сердце — чёрный чай, шафран.',
      'Шлейф — замша, дым костра.',
    ])
    expect(wrapper.get('.item-effect').text()).toBe('+0,01 к коэффициенту опыта за текст')
    expect(wrapper.find('[data-action="use"]').exists()).toBe(false)
  })

  it('refreshes prices on level changes and preserves the cart when a server trade fails', async () => {
    const { wrapper, state, trade } = setup()
    trade.mockResolvedValue(false)
    const perfume = shopCatalog.findIndex(item => item[1] === 'First Cherry')
    await wrapper.setProps({ state: { ...state, coins: '100000.000000', level: 1 } })
    await wrapper.findAll('.item-category')[2]!.trigger('click')
    await wrapper.get('.item-add').trigger('click')
    const cart = wrapper.getComponent(ShoppingCart)
    expect(cart.props('lines')[0]?.item.price).toBe(50_000)
    await wrapper.setProps({ state: { ...state, coins: '100000.000000', level: 2 } })
    expect(cart.props('lines')[0]?.item.price).toBe(57_500)
    await wrapper.get('.cart-trigger').trigger('click')
    await wrapper.get('.shopping-cart__actions button:last-child').trigger('click')
    await flushPromises()
    expect(trade).toHaveBeenCalledExactlyOnceWith(perfume, 'buy', 1)
    expect(cart.props('lines')).toHaveLength(1)
  })
})
