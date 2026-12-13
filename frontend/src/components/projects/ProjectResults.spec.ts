import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { expect, it } from 'vitest'
import ProjectResults from './ProjectResults.vue'

it('distinguishes a pending list, a failed read, a filtered list and a genuinely empty workspace', async () => {
  const view = mount(ProjectResults, {
    props: { count: 0, loading: true, hasFilters: false },
    global: { plugins: [createPinia()] },
    slots: { default: '<article>Project</article>' },
  })
  const summary = view.get('.results-summary')
  expect(summary.text()).toBe('')
  expect(view.find('[aria-busy=true]').exists()).toBe(true)
  await view.setProps({ loading: false, error: 'Unavailable' })
  expect(summary.text()).toBe('')
  expect(view.text()).toContain('Unavailable')
  await view.get('button').trigger('click')
  expect(view.emitted('retry')).toHaveLength(1)
  await view.setProps({ error: null, hasFilters: true })
  expect(summary.text()).toMatch(/0$/)
  await view.get('button').trigger('click')
  expect(view.emitted('reset')).toHaveLength(1)
  await view.setProps({ hasFilters: false, unavailable: 'Read only' })
  expect(view.find('button').exists()).toBe(false)
  await view.setProps({ unavailable: undefined })
  await view.get('button').trigger('click')
  expect(view.emitted('create')).toHaveLength(1)
  await view.setProps({ count: 2 })
  expect(summary.text()).toMatch(/2$/)
  expect(view.find('article').exists()).toBe(true)
})
