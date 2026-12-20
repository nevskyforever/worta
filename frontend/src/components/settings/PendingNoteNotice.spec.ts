import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it } from 'vitest'
import type { PendingNote } from '@/platform/web/pendingNote'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import PendingNoteNotice from './PendingNoteNotice.vue'

function draft(): PendingNote {
  return {
    unchanged: true, html: true,
    edit: {
      kind: 'note', cursor: 7, projectId: 'p', eventId: crypto.randomUUID(), stageId: null,
      noteId: 'n', create: false, pinned: true, title: '<i>Title</i>',
      content: '<p>One <b>two</b></p><script>hidden</script><img src="invalid"><p>Three</p>',
      checklist: [{ id: 'todo', text: '<em>To do</em>', checked: true }], tags: ['<b>tag</b>', 'draft'],
    },
  }
}

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })

function open(pending = draft()) {
  const pinia = createPinia()
  const locale = useLocaleStore(pinia)
  locale.language = 'ru'
  const wrapper = mount(PendingNoteNotice, {
    props: { pending, busy: false, canRetry: true }, global: { plugins: [pinia] },
  })
  cleanup.push(() => wrapper.unmount())
  return { wrapper, locale }
}

const retry = '[data-testid=retry-note]'
const secondary = 'button.nf-button--secondary'
const abandon = 'button.nf-button--danger'

describe('reviewing an unconfirmed note', () => {
  it('previews HTML as inert readable text, with literal title, checklist, tags and plain note text', async () => {
    const pending = draft()
    const { wrapper } = open(pending)
    const preview = wrapper.get('.pending-note__preview')
    expect(preview.text()).toContain('One two\nThree')
    expect(preview.text()).not.toContain('hidden')
    expect(preview.text()).toContain('<i>Title</i>')
    expect(preview.text()).toContain('☑ <em>To do</em>')
    expect(preview.text()).toContain('<b>tag</b>, draft')
    expect(preview.find('script,img,b,i,em,p').exists()).toBe(false)
    await wrapper.setProps({ pending: { ...pending, html: false } })
    expect(preview.text()).toContain(pending.edit.content)
    expect(preview.find('script,img,b,i,em,p').exists()).toBe(false)
    expect(wrapper.emitted('resolve')).toBeUndefined()
  })

  it('allows an explicit retry only when the operation is available and idle', async () => {
    const { wrapper } = open()
    await wrapper.setProps({ canRetry: false })
    expect(wrapper.get(retry).attributes('disabled')).toBeDefined()
    await wrapper.setProps({ busy: true, canRetry: true })
    expect(wrapper.attributes('aria-busy')).toBe('true')
    expect(wrapper.get(retry).attributes('disabled')).toBeDefined()
    expect(wrapper.get(secondary).attributes('disabled')).toBeDefined()
    expect(wrapper.emitted('resolve')).toBeUndefined()
    await wrapper.setProps({ busy: false })
    await wrapper.get(retry).trigger('click')
    expect(wrapper.emitted('resolve')).toEqual([['retry']])
  })

  it('shows stale edits for copying, supports cancellation and requires explicit confirmation before abandoning', async () => {
    const { wrapper } = open({ ...draft(), unchanged: false })
    expect(wrapper.text()).toContain('Версия на сервере изменилась')
    expect(wrapper.text()).toContain('One two')
    expect(wrapper.find(retry).exists()).toBe(false)
    expect(wrapper.find(abandon).exists()).toBe(false)
    await wrapper.get(secondary).trigger('click')
    expect(wrapper.get('[role=alert]').text()).toContain('Удалить неподтверждённую правку')
    expect(wrapper.get(secondary).text()).toBe('Отмена')
    await wrapper.get(secondary).trigger('click')
    expect(wrapper.find(abandon).exists()).toBe(false)
    expect(wrapper.emitted('resolve')).toBeUndefined()
    await wrapper.get(secondary).trigger('click')
    await wrapper.setProps({ busy: true })
    expect(wrapper.get(abandon).attributes('disabled')).toBeDefined()
    await wrapper.setProps({ busy: false })
    await wrapper.get(abandon).trigger('click')
    expect(wrapper.emitted('resolve')).toEqual([['abandon']])
  })

  it('never carries confirmation over to a different edit or a retry-only operation', async () => {
    const { wrapper } = open()
    await wrapper.get(secondary).trigger('click')
    await wrapper.setProps({ pending: draft() })
    expect(wrapper.find(abandon).exists()).toBe(false)
    await wrapper.get(secondary).trigger('click')
    await wrapper.setProps({ retryOnly: true })
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    expect(wrapper.findAll('button')).toHaveLength(1)
    await wrapper.get(retry).trigger('click')
    expect(wrapper.emitted('resolve')).toEqual([['retry']])
    await wrapper.setProps({ retryOnly: false })
    expect(wrapper.find(abandon).exists()).toBe(false)
  })

  it('labels deletion separately and updates action labels on language change', async () => {
    const pending = draft()
    pending.edit = { ...pending.edit, remove: true, title: '', content: '', tags: [], checklist: [] }
    const { wrapper, locale } = open(pending)
    expect(wrapper.get('summary').text()).toBe('Не подтверждено удаление заметки')
    for (const { code } of SUPPORTED_LANGUAGES) {
      locale.language = code
      await wrapper.vm.$nextTick()
      expect(wrapper.get(retry).text()).toBeTruthy()
      expect(wrapper.get(secondary).text()).toBeTruthy()
      if (code !== 'ru') expect(wrapper.text()).not.toMatch(/[а-яё]/i)
    }
  })
})
