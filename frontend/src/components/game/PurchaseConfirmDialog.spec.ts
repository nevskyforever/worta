import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import type { GameItem } from '@/types/game'

import PurchaseConfirmDialog from './PurchaseConfirmDialog.vue'

const item: GameItem = {
  id: 'revival-potion',
  key: 'Зелье воскрешения',
  category: 'Зелья',
  name: 'Зелье воскрешения',
  description: null,
  price: 100,
  count: 0,
  sellable: false,
  usable: false,
  buy: true,
}

describe('PurchaseConfirmDialog', () => {
  it('shows the total inside the existing item dialog with no nested or scrolling content', async () => {
    const wrapper = mount(PurchaseConfirmDialog, {
      props: { item, count: 2, busy: false, canBuy: true, canAdd: true, back: false, queued: 0, shortfall: 0 },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.find('ion-modal, ion-content, dialog').exists()).toBe(false)
    expect(wrapper.get('.purchase-confirm__total').text()).toContain('200')
    const buy = wrapper.get('.purchase-confirm__actions button:last-child')
    await buy.trigger('click', { shiftKey: true })
    expect(wrapper.emitted('addToCart')).toHaveLength(1)
    expect(wrapper.emitted('confirm')).toBeUndefined()
    await wrapper.setProps({ canAdd: false, queued: 1 })
    await buy.trigger('click', { shiftKey: true })
    expect(wrapper.emitted('addToCart')).toHaveLength(1)
    expect(wrapper.emitted('confirm')).toBeUndefined()
    await buy.trigger('click')
    expect(wrapper.emitted('confirm')).toHaveLength(1)
    await wrapper.setProps({ busy: true })
    expect(buy.attributes('disabled')).toBeDefined()
  })
})
