import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { expect,it,vi } from 'vitest'
import golden from '@/cloud/__fixtures__/gameCodecV1.json'
import type { AccountGameBase } from '@/cloud/gameCodec'
import { useLocaleStore } from '@/stores/locale'
import { contentApi } from '@/api/content'
import { bundledLocale } from '@/content/bundledContent'
import BrowserAccountGameRead from './BrowserAccountGameRead.vue'
it('shows real account balances and canonical inventory in six languages, with no resource mutation controls',async()=>{
 vi.spyOn(contentApi,'locale').mockImplementation(async language=>bundledLocale(language))
 const event=golden.examples.find(v=>v.name==='account-genesis')!.event
 if(event.action.kind!=='genesis'||!event.action.base||!('coins' in event.action.base))throw Error('fixture')
 const value=structuredClone(event.action.base) as AccountGameBase,pinia=createPinia(),locale=useLocaleStore(pinia)
 const wrapper=mount(BrowserAccountGameRead,{props:{value},global:{plugins:[pinia],stubs:{IonIcon:true}}})
 for(const language of ['ru','en','es','de','fr','pt_BR'] as const){
  await locale.setLanguage(language)
  expect(wrapper.text()).toContain(locale.translate('Параметры персонажа'))
  expect(wrapper.text()).toContain(locale.translate('Навыки'))
  expect(wrapper.get('[data-testid="cloud-game-coins"]').text()).toBe(locale.formatNumber(Number(value.coins),2))
  expect(wrapper.get('[data-testid="cloud-game-level"]').text()).toBe(String(value.level))
  expect(wrapper.findAll('button:not(.item-category, .item-details)')).toHaveLength(0)
  const search=wrapper.get('input[type="search"]')
  expect(search.attributes('placeholder')).toBe(locale.translate('Поиск по инвентарю'))
  const name=wrapper.get('.item-details .game-tile-name').text()
  await search.setValue(name.toLocaleUpperCase(locale.localeTag))
  expect(wrapper.get('.item-details .game-tile-name').text()).toBe(name)
  await search.setValue('')
  expect(wrapper.get('.count-badge').text()).toBe('×2')
  await wrapper.get('.item-details').trigger('click')
  expect(wrapper.get('.game-detail .game-art').attributes('data-art')).toBe('freeze')
  expect(wrapper.findAll('button:not(.item-category, .item-details, .game-detail-close), input:not([type="search"])')).toHaveLength(0)
  await wrapper.get('.game-detail-close').trigger('click')
 }
 const next=structuredClone(value);next.coins='225.000000';next.inventory[0]!.count=3
 await wrapper.setProps({value:next})
 expect(wrapper.get('[data-testid="cloud-game-coins"]').text()).toBe(locale.formatNumber(225,2))
 expect(wrapper.get('.count-badge').text()).toBe('×3')
 expect(value.inventory[0]!.count).toBe(2)
})

it('projects only confirmed overview and growth fields, including the level cap', async () => {
  const event = golden.examples.find(v => v.name === 'account-genesis')!.event
  const value = structuredClone(event.action.base) as AccountGameBase
  value.level = 99
  value.writing_bonus = '0.250000'
  value.skills.endurance = 3
  const wrapper = mount(BrowserAccountGameRead, {
    props: { value, view: 'overview' }, global: { plugins: [createPinia()], stubs: { AnimatedNumber: true } },
  })
  expect(wrapper.get('.level-card small').text()).toContain('Максимальный уровень')
  expect(wrapper.get('.tag-list').text()).toContain('25%')
  expect(wrapper.findAll('.resource-card')).toHaveLength(5)
  expect(wrapper.text()).toContain('Стрик сессий')
  expect(wrapper.findAll('.buff-columns .empty-copy')).toHaveLength(2)
  await wrapper.setProps({value: {...value, inventory:[{category:'Парфюм',item_id:'My Dance',count:1}]}})
  expect(wrapper.get('.buff-list strong').text()).toContain('Ритм танца')
  expect(wrapper.find('.buff-list time').exists()).toBe(false)
  await wrapper.setProps({value})
  expect(wrapper.find('.buff-list').exists()).toBe(false)
  await wrapper.setProps({ view: 'growth' })
  expect(wrapper.get('#growth-panel-inspiration').text()).toContain('Творческий импульс')
  expect(wrapper.findAll('#growth-panel-inspiration .feature-card .game-art').map(art => art.attributes('data-art')))
    .toEqual(['lightning', 'spark', 'target'])
  expect(wrapper.get('#growth-panel-inspiration button').attributes('disabled')).toBeDefined()
  await wrapper.get('#growth-tab-skills').trigger('click')
  expect(wrapper.get('#growth-panel-skills').text()).toContain('75%')
  expect(wrapper.findAll('.feature-card button:disabled')).toHaveLength(3)
  expect(wrapper.findAll('.growth-tabs button')).toHaveLength(4)
  await wrapper.get('#growth-tab-specialization').trigger('click')
  expect(wrapper.findAll('.feature-card button:disabled')).toHaveLength(5)
  await wrapper.get('#growth-tab-quests').trigger('click')
  expect(wrapper.findAll('.quest-card')).toHaveLength(65)
  expect(wrapper.findAll('.quest-card button:disabled')).toHaveLength(65)
  await wrapper.setProps({questsWritable:true})
  await wrapper.get('.quest-card button').trigger('click')
  expect(wrapper.emitted('quest')?.[0]).toEqual([{kind:'quest',id:'reach_level_2',start:true}])
})
