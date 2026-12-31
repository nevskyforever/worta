import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { writingPerfumes } from '@/cloud/perfumes'
import type { GameInventory, ShopCatalog } from '@/types/game'

import InventoryShopPanel from './InventoryShopPanel.vue'

const inventory: GameInventory = {
  categories: [
    {
      key: 'Предметы',
      name: 'Предметы',
      items: [
        {
          id: 'Предметы:Лотерейный билет',
          key: 'Лотерейный билет',
          category: 'Предметы',
          name: '🎟️ Лотерейный билет',
          description: 'Лотерея',
          effect: 'Испытать удачу',
          count: 1,
          sellable: false,
          usable: true,
          buy: true,
        },
        {
          id: 'Предметы:Заморозка',
          key: 'Заморозка',
          category: 'Предметы',
          name: '❄️ Заморозка',
          description: 'Сохранить серию',
          count: 1,
          sellable: true,
          usable: true,
          buy: true,
        },
        {
          id: 'Предметы:Печатная машинка Хемингуэя',
          key: 'Печатная машинка Хемингуэя',
          category: 'Предметы',
          name: '📠 Печатная машинка Хемингуэя',
          description: 'Постоянный бонус',
          effect: 'Опыт +0,5',
          count: 1,
          sellable: true,
          usable: false,
          buy: true,
        },
      ],
    },
    { key: 'Зелья', name: 'Зелья', items: [] },
    { key: 'Награды', name: 'Награды', items: [] },
  ],
}

const shop: ShopCatalog = {
  categories: [{ key: 'Зелья', name: 'Зелья', items: [] }],
  custom_awards: { items: [] },
}

describe('InventoryShopPanel', () => {
  it.each(['inventory', 'shop'] as const)('searches all %s categories and restores the previous filter', async view => {
    const data = structuredClone(inventory)
    const ticket = data.categories[0]!.items[0]!
    ticket.count = 0
    data.categories[1]!.items.push({
      ...ticket, category: 'Зелья', id: 'Зелья:Зелье полёта', key: 'Зелье полёта', name: 'Зелье полёта',
      description: 'Сохранить полёт', count: 2,
    })
    const wrapper = mount(InventoryShopPanel, {
      props: { view, inventory: data, shop: { ...shop, categories: data.categories }, busy: false, canOpenCredit: false },
      global: { plugins: [createPinia()] },
    })
    const active = () => wrapper.get('.item-category[aria-pressed=true]').attributes('value')
    const search = wrapper.get('input[type="search"]')
    const select = (name: string) => wrapper.get('.item-category[value="' + name + '"]').trigger('click')
    expect(active()).toBe('Все')
    expect(wrapper.findAll('.item-details')).toHaveLength(view === 'shop' ? 4 : 3)
    expect(search.attributes('aria-label')).toBe(view === 'shop' ? 'Поиск по магазину' : 'Поиск по инвентарю')
    await select('Предметы')
    await search.setValue('  СОХРАНИТЬ ')
    expect(active()).toBe('Все')
    expect(wrapper.findAll('.item-category small').map(count => count.text())).toEqual(['2','1','1','0'])
    await select('Зелья')
    expect(wrapper.findAll('.item-details')).toHaveLength(1)
    expect(wrapper.get('.item-details').attributes('value')).toBe('Зелье полёта')
    await search.setValue('нет совпадений')
    expect(wrapper.get('[role="status"]').text()).toBe('Ничего не найдено')
    await search.trigger('keydown', { key: 'Escape' })
    expect(active()).toBe('Предметы')
    await search.setValue('полет   зелья')
    expect(wrapper.get('.item-details').attributes('value')).toBe('Зелье полёта')
    await search.setValue('опыт')
    expect(wrapper.get('.item-details').attributes('value')).toBe('Печатная машинка Хемингуэя')
    await wrapper.get('.item-search button').trigger('click')
    expect(active()).toBe('Предметы')
    await select('Все')
    expect(wrapper.emitted('inventoryCategory')).toEqual(view === 'inventory' ? [['Предметы'], ['Все']] : undefined)
    expect(wrapper.emitted('buy')).toBeUndefined()
    expect(wrapper.emitted('use')).toBeUndefined()
  })

  it('counts owned perfumes by tier and updates the stronger-bottle hint after a sale', async () => {
    const data = structuredClone(inventory)
    const perfumes = {
      name: 'Парфюм', key: 'Парфюм',
      items: ['Paper Dove', 'Wings of Zest', 'Blush Interlude', 'Clockwork Thaw', 'First Cherry'].map(key => ({
        id: 'Парфюм:' + key, key, name: key, category: 'Парфюм', description: writingPerfumes.get(key)?.description ?? null,
        sellable: true, buy: true, usable: false, count: 1, maximum_quantity: 1,
      })),
    }
    data.categories.push(perfumes)
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory: data, shop, busy: false, view: 'inventory', canOpenCredit: false, initialInventoryCategory: 'Парфюм' },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.findAll('.perfume-filters small').map(count => count.text())).toEqual(['5', '3', '2', '0'])
    await wrapper.get('.perfume-filters button[value="niche"]').trigger('click')
    expect(wrapper.get('.empty-copy').text()).toBe('В этом классе пока нет ароматов.')
    await wrapper.get('.perfume-filters button[value="budget"]').trigger('click')
    const search = wrapper.get('input[type="search"]')
    await search.setValue('заморозка')
    expect(wrapper.get('.item-details').attributes('value')).toBe('Заморозка')
    await search.setValue('')
    expect(wrapper.get('.perfume-filters [aria-pressed=true]').attributes('value')).toBe('budget')
    expect(wrapper.emitted('inventoryCategory')).toBeUndefined()
    expect(wrapper.findAll('.item-card')).toHaveLength(3)
    const open = (key: string) => wrapper.get('.item-details[value="' + key + '"]').trigger('click')
    await open('Wings of Zest')
    expect(wrapper.find('.perfume-rule strong').exists()).toBe(false)
    await wrapper.get('[data-action="sell"]').trigger('click')
    await wrapper.get('[data-action="confirm-sale"]').trigger('click')
    expect(wrapper.emitted('sell')).toEqual([[{ category: 'Парфюм', item_id: 'Wings of Zest', count: 1 }]])
    await open('Paper Dove')
    expect(wrapper.get('.item-description').text()).toContain('хлопковой рубашки, высушенной на ветру')
    expect(wrapper.get('.perfume-pyramid').text()).toContain('Сердце — хлопок, ландыш.')
    expect(wrapper.get('.perfume-rule strong').text()).toContain('«Wings of Zest»')
    const updated = structuredClone(data)
    updated.categories.at(-1)!.items[1]!.count = 0
    await wrapper.setProps({ inventory: updated })
    expect(wrapper.findAll('.perfume-filters small').map(count => count.text())).toEqual(['4', '2', '2', '0'])
    expect(wrapper.findAll('.item-card')).toHaveLength(2)
    expect(wrapper.get('.item-meta .perfume-tier').text()).toBe('Бюджет')
    expect(wrapper.find('.perfume-rule strong').exists()).toBe(false)
  })

  it('shows only owned items, updates after the last item is removed and keeps the shop catalog', async () => {
    const data = structuredClone(inventory)
    data.categories[0]!.items[0]!.count = 0
    data.categories[0]!.items[1]!.count = 2
    data.categories[0]!.items[2]!.count = 0
    const catalog: ShopCatalog = { ...shop, categories: structuredClone(data.categories) }
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory: data, shop: catalog, busy: false, view: 'inventory', canOpenCredit: false },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.findAll('.item-card')).toHaveLength(1)
    expect(wrapper.get('.count-badge').text()).toBe('×2')
    const depleted = structuredClone(data)
    depleted.categories[0]!.items[1]!.count = 0
    await wrapper.setProps({ inventory: depleted })
    expect(wrapper.findAll('.item-card')).toHaveLength(0)
    expect(wrapper.get('.empty-copy').text()).toContain('В этой категории пока нет предметов.')
    await wrapper.setProps({ view: 'shop' })
    expect(wrapper.findAll('.item-card')).toHaveLength(3)
    expect(data.categories[0]!.items).toHaveLength(3)
  })

  it('restores and emits the persisted inventory category without changing shop state', async () => {
    const wrapper = mount(InventoryShopPanel, {
      props: {
        inventory,
        shop,
        busy: false,
        view: 'inventory',
        canOpenCredit: false,
        initialInventoryCategory: 'Награды',
      },
      global: { plugins: [createPinia()] },
    })

    expect(wrapper.get('.item-category[aria-pressed=true]').text()).toContain('Награды')
    await wrapper.get('.item-category[value="Зелья"]').trigger('click')

    expect(wrapper.emitted('inventoryCategory')?.[0]).toEqual(['Зелья'])
    await wrapper.setProps({ view: 'shop' })
    expect(wrapper.get('.item-category[aria-pressed=true]').text()).toContain('Все')
    expect(wrapper.emitted('inventoryCategory')).toHaveLength(1)
  })

  it('uses the explicit usable flag and routes freeze to the streak selector', async () => {
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory, shop, busy: false, view: 'inventory', canOpenCredit: false },
      global: { plugins: [createPinia()] },
    })

    expect(wrapper.findAll('.item-card')).toHaveLength(3)
    const [ticket, freeze, permanent] = wrapper.findAll('.item-details')
    expect(ticket!.text()).toContain('Лотерейный билет')
    expect(ticket!.text()).not.toContain('🎟')
    await ticket!.trigger('click')
    expect(wrapper.get('.item-actions button:last-child').text()).toBe('Разыграть')
    await wrapper.get('.item-actions button:last-child').trigger('click')
    expect(wrapper.emitted('use')).toEqual([[{ category: 'Предметы', item_id: 'Лотерейный билет', count: 1 }]])
    await permanent!.trigger('click')
    expect(wrapper.get('.item-actions').text()).not.toContain('Использовать')
    expect(wrapper.get('.item-actions').text()).toContain('Купить')
    await wrapper.get('.game-detail-close').trigger('click')
    await freeze!.trigger('click')
    const freezeButton = wrapper.get('.item-actions button:last-child')
    expect(freezeButton.text()).toBe('Выбрать серию')
    await freezeButton.trigger('click')
    expect(wrapper.emitted('freeze')).toHaveLength(1)
    expect(wrapper.find('.game-detail').exists()).toBe(false)
  })

  it('adds an item to the cart when Buy is clicked with Shift', async () => {
    const cartInventory: GameInventory = structuredClone(inventory)
    cartInventory.categories[0]!.items[0]!.can_buy = true
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory: cartInventory, shop, busy: false, view: 'inventory', canOpenCredit: false },
      global: { plugins: [createPinia()] },
    })

    await wrapper.get('.item-details').trigger('click')
    await wrapper.get('.item-actions .nf-button').trigger('click', { shiftKey: true })

    expect(wrapper.emitted('addToCart')?.[0]?.[0]).toMatchObject({
      key: 'Лотерейный билет',
    })
  })

  it('keeps a credit-eligible item purchasable when coins are insufficient', async () => {
    const creditInventory: GameInventory = structuredClone(inventory)
    const item = creditInventory.categories[0]!.items[0]!
    item.can_buy = false
    item.available_for_level = true
    item.credit_allowed = true
    const wrapper = mount(InventoryShopPanel, {
      props: {
        inventory: creditInventory,
        shop,
        busy: false,
        view: 'inventory',
        canOpenCredit: true,
      },
      global: { plugins: [createPinia()] },
    })

    await wrapper.get('.item-details').trigger('click')
    const buyButton = wrapper.get('.item-actions .nf-button')
    expect(buyButton.attributes('disabled')).toBeUndefined()
    await buyButton.trigger('click')
    expect(wrapper.emitted('buy')).toBeUndefined()
    expect(wrapper.findAll('.game-detail')).toHaveLength(1)
    await wrapper.get('.purchase-confirm__actions button:last-child').trigger('click')
    expect(wrapper.emitted('buy')?.[0]?.[0]).toMatchObject({
      item_id: 'Лотерейный билет',
    })
  })

  it('disables buying when inventory has reached the item maximum', async () => {
    const fullInventory: GameInventory = structuredClone(inventory)
    const item = fullInventory.categories[0]!.items[0]!
    item.count = 1
    item.maximum_quantity = 1
    item.can_buy = true
    const wrapper = mount(InventoryShopPanel, {
      props: {
        inventory: fullInventory,
        shop,
        busy: false,
        view: 'inventory',
        canOpenCredit: true,
      },
      global: { plugins: [createPinia()] },
    })

    await wrapper.get('.item-details').trigger('click')
    expect(wrapper.get('.item-actions .nf-button').attributes('disabled')).toBeDefined()
  })
})

it('retains selectable authenticated inventory while hiding mutation controls in read-only mode', async () => {
  const wrapper = mount(InventoryShopPanel, {
    props: { inventory, shop, busy: false, view: 'inventory', canOpenCredit: false, readOnly: true },
    global: { plugins: [createPinia()] },
  })
  expect(wrapper.findAll('.item-card')).toHaveLength(3)
  await wrapper.get('.item-details').trigger('click')
  expect(wrapper.get('.item-description').text()).toBe('Лотерея')
  expect(wrapper.find('.item-actions').exists()).toBe(false)
  expect(wrapper.find('input:not([type="search"])').exists()).toBe(false)
  await wrapper.get('.game-detail-close').trigger('click')
  await wrapper.get('.item-category[value="Зелья"]').trigger('click')
  expect(wrapper.findAll('.item-card')).toHaveLength(0)
  expect(wrapper.emitted('buy')).toBeUndefined()
  expect(wrapper.emitted('use')).toBeUndefined()
  await wrapper.setProps({readOnly:false})
  await wrapper.get('.item-category').trigger('click')
  await wrapper.get('.item-details').trigger('click')
  expect(wrapper.findAll('.item-actions button').length).toBeGreaterThan(0)
})

describe('item showcase', () => {
  const product = {
    ...inventory.categories[0]!.items[0]!, price: 29, can_buy: true, maximum_quantity: 4, credit_allowed: false,
  }
  const catalog = {
    ...shop,
    categories: [{
      key: product.category,
      name: product.category,
      items: [product, { ...inventory.categories[0]!.items[1]!, available_for_level: false, level: 3 }],
    }],
  }

  it('distinguishes adding one item, viewing the cart, and confirming a quantity', async () => {
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory, shop: catalog, view: 'shop', busy: false, coins: 70, canOpenCredit: true },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.findAll('.item-add')).toHaveLength(1)
    await wrapper.get('.item-add').trigger('click')
    expect(wrapper.emitted('addToCart')).toEqual([[product, 1]])
    expect(wrapper.emitted('buy')).toBeUndefined()
    await wrapper.setProps({ cartLines: [{ item: product, count: 2 }] })
    await wrapper.get('.item-add.queued').trigger('click')
    expect(wrapper.emitted('openCart')).toHaveLength(1)
    expect(wrapper.emitted('addToCart')).toHaveLength(1)
    await wrapper.get('.item-details').trigger('click')
    expect(wrapper.findAll('.game-detail')).toHaveLength(1)
    const quantity = wrapper.get('#item-count')
    expect(quantity.attributes('max')).toBe('3')
    const add = wrapper.get('.purchase-confirm__actions button:nth-child(2)')
    const buy = wrapper.get('.purchase-confirm__actions button:last-child')
    expect(add.attributes('disabled')).toBeUndefined()
    for (const invalid of ['', '0', '1.5', '4']) {
      await quantity.setValue(invalid)
      expect(add.attributes('disabled')).toBeDefined()
      expect(buy.attributes('disabled')).toBeDefined()
    }
    await quantity.setValue('3')
    expect(buy.attributes('disabled')).toBeDefined()
    expect(wrapper.get('.shortfall').text()).toContain('17')
    await quantity.setValue('2')
    expect(add.attributes('disabled')).toBeDefined()
    expect(wrapper.get('.purchase-confirm__total').text()).toContain('58')
    await buy.trigger('click')
    expect(wrapper.emitted('buy')).toEqual([[{ category: 'Предметы', item_id: product.key, count: 2 }]])
    expect(wrapper.find('.game-detail').exists()).toBe(false)
    await wrapper.findAll('.item-details')[1]!.trigger('click')
    expect(wrapper.get('.item-meta').text()).toContain('Требуемый уровень 3')
    expect(wrapper.get('.purchase-confirm__actions button:last-child').attributes('disabled')).toBeDefined()
  })

  it('previews resale, supports going back and only emits the confirmed selection', async () => {
    const data = structuredClone(inventory)
    Object.assign(data.categories[0]!.items[1]!, { count: 2, sell_price: 10.5 })
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory: data, shop, busy: false, view: 'inventory', canOpenCredit: false },
      global: { plugins: [createPinia()] },
    })
    await wrapper.findAll('.item-details')[1]!.trigger('click')
    await wrapper.get('.stepper button:last-child').trigger('click')
    await wrapper.get('.item-actions button:nth-child(2)').trigger('click')
    expect(wrapper.text()).toContain('21 монет')
    await wrapper.get('.item-actions button').trigger('click')
    expect(wrapper.emitted('sell')).toBeUndefined()
    await wrapper.get('.item-actions button:nth-child(2)').trigger('click')
    await wrapper.get('.item-actions button:last-child').trigger('click')
    expect(wrapper.emitted('sell')).toEqual([[{ category: 'Предметы', item_id: 'Заморозка', count: 2 }]])
  })

  it('preserves unknown names and passes current quantities to custom actions', async () => {
    const data = structuredClone(inventory)
    Object.assign(data.categories[0]!.items[0]!, { name: '🎟️ Мой предмет', known: false, count: 2 })
    const wrapper = mount(InventoryShopPanel, {
      props: { inventory: data, shop, busy: false, view: 'inventory', canOpenCredit: false },
      slots: { actions: '<template #actions="{ item, quantity }">{{ item.name }} ×{{ quantity }}</template>' },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.get('.item-details').text()).toContain('🎟️ Мой предмет')
    await wrapper.get('.item-details').trigger('click')
    await wrapper.get('#item-count').setValue('2')
    expect(wrapper.get('.item-actions').text()).toBe('🎟️ Мой предмет ×2')
    await wrapper.setProps({ inventory: { categories: [] } })
    expect(wrapper.find('.game-detail').exists()).toBe(false)
  })

  it('resolves an earned sign by its original key and displays its confirmed bonus without trade actions', async () => {
    const key = '⭐️ Знак дисциплины'
    const sign = {
      ...product, id: 'Награды:' + key, key, name: key, known: true, category: 'Награды',
      description: 'Награда за запасной день и заботу о стрике.', effect: null, buy: false, usable: false,
    }
    const wrapper = mount(InventoryShopPanel, {
      props: {
        inventory: { categories: [{ key: 'Награды', name: 'Награды', items: [sign] }] },
        shop, busy: false, view: 'inventory', canOpenCredit: false,
      },
      global: { plugins: [createPinia()] },
    })
    expect(wrapper.get('.game-tile-name').text()).toBe('Знак дисциплины')
    expect(wrapper.get('.item-details').attributes('value')).toBe(key)
    await wrapper.get('.item-details').trigger('click')
    expect(wrapper.get('.item-effect').text()).toContain('восстановлению здоровья')
    expect(wrapper.get('.item-effect').text()).toContain('+0.025')
    expect(wrapper.findAll('.item-actions button')).toHaveLength(0)
  })
})
