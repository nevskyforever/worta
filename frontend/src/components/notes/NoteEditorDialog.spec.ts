import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { noteFixture } from '@/test/noteFixtures'

import NoteEditorDialog from './NoteEditorDialog.vue'

afterEach(() => vi.useRealTimers())

let presentDeferredModal: (() => void) | undefined
let mountDeferredModalContent: (() => void) | undefined

const DeferredIonModal = defineComponent({
  name: 'IonModal',
  props: { isOpen: Boolean },
  emits: ['didPresent', 'didDismiss'],
  setup(_props, { emit, slots }) {
    const presented = ref(false)
    mountDeferredModalContent = () => {
      presented.value = true
    }
    presentDeferredModal = () => {
      emit('didPresent')
    }
    return () => h('div', presented.value ? slots.default?.() : [])
  },
})

function mountDialog(content: string, contentFormat:'html'|'plain'='html', attachTo?: HTMLElement) {
  return mount(NoteEditorDialog, {
    attachTo,
    props: { open: true, note: noteFixture({ content,content_format:contentFormat }) },
    global: {
      plugins: [createPinia()],
      stubs: {
        IonModal: DeferredIonModal,
        IonContent: { template: '<div><slot /></div>' },
        IonHeader: { template: '<div><slot /></div>' },
        IonIcon: true,
        IonSpinner: true,
      },
    },
  })
}

describe('NoteEditorDialog', () => {
  it('centers a rich-text match across formatting and whitespace without rewriting the note', async () => {
    const body = '<p>' + 'Вступление. '.repeat(1000) + '</p><p>Мо<strong>рской</strong>   берег</p><p>Вечер.</p>'
    const viewport = document.createElement('main')
    viewport.className = 'app-main'
    document.body.append(viewport)
    Object.defineProperty(viewport, 'clientHeight', { value: 400 })
    const original = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true, value: () => ({ top: 1800, height: 20 }),
    })
    const wrapper = mountDialog(body, 'html', viewport)
    try {
      await wrapper.setProps({ matchedText: 'Морской берег', autosave: true })
      mountDeferredModalContent?.()
      await flushPromises()
      presentDeferredModal?.()
      await flushPromises()
      expect(document.getSelection()?.toString()).toBe('Морской   берег')
      expect(viewport.scrollTop).toBe(1610)
      expect(wrapper.emitted('autosaveStatus')).toBeUndefined()
      await wrapper.get('form').trigger('submit')
      expect(wrapper.emitted('submit')?.[0]?.[1]).toMatchObject({ content: body })
    } finally {
      wrapper.unmount()
      viewport.remove()
      if (original) Object.defineProperty(Range.prototype, 'getBoundingClientRect', original)
      else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    }
  })

  it('selects literal content in a linked map note and never treats it as HTML', async () => {
    const content = '☀️ Заметка\n\nТайна <маяка>'
    const wrapper = mountDialog(content, 'plain', document.body)
    try {
      await wrapper.setProps({
        note: noteFixture({ source_type: 'mindmap', content_format: 'plain', content }),
        matchedText: 'Тайна <маяка>',
      })
      mountDeferredModalContent?.()
      await flushPromises()
      presentDeferredModal?.()
      await flushPromises()
      expect(document.getSelection()?.toString()).toBe('Тайна <маяка>')
      expect(wrapper.get('.note-content-editor').text()).toBe(content)
    } finally { wrapper.unmount() }
  })

  it('focuses and selects a checklist item below the preview cutoff', async () => {
    const wrapper = mountDialog('', 'html', document.body)
    const checklist = Array.from({ length: 8 }, (_, i) => ({ id: String(i), checked: false, text: 'Пункт   ' + i }))
    try {
      await wrapper.setProps({ note: noteFixture({ id: 'list', checklist }), matchedText: 'Пункт 7' })
      mountDeferredModalContent?.()
      await flushPromises()
      const input = wrapper.findAll<HTMLInputElement>('.checklist-row input[type="text"]')[7]!.element
      input.scrollIntoView = vi.fn()
      presentDeferredModal?.()
      await flushPromises()
      expect(document.activeElement).toBe(input)
      expect(input.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
      expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe('Пункт   7')
    } finally { wrapper.unmount() }
  })

  it('rebuilds stored formatting without loading embedded elements or modifying an untouched body', async () => {
    const body = '<p id="old" style="color:red">Text <strong>bold</strong><img src="cover.png"></p>' +
      '<iframe>frame</iframe><svg><title>hidden</title></svg><a href="file:///draft">local</a>'
    const wrapper = mountDialog(body)
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()
    expect(wrapper.get('.note-content-editor').element.innerHTML).toBe('<p>Text <strong>bold</strong></p>local')
    await wrapper.get('input[name="title"]').setValue('New title')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')?.[0]?.[1]).toMatchObject({ title: 'New title', content: body })
    wrapper.unmount()
  })

  it.each(['paste', 'drop'])('filters %s before insertion, preserves safe links and saves only formatting', async kind => {
    const wrapper = mountDialog('Before', 'html', document.body)
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()
    const editor = wrapper.get('.note-content-editor').element
    const selection = document.getSelection()!
    selection.collapse(editor, 1)
    const transfer = { getData: (type: string) => type === 'text/html'
      ? '<b class="old">After</b><a href="https://example.test/book" target="frame">link</a><object>object</object>'
      : 'Afterlink' }
    const event = new Event(kind, { bubbles: true, cancelable: true })
    Object.defineProperty(event, kind === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer })
    const original = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint')
    try {
      if (kind === 'drop') Object.defineProperty(document, 'caretPositionFromPoint', {
        configurable: true, value: () => ({ offsetNode: editor, offset: 1 }),
      })
      editor.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      const expected = 'Before<b>After</b><a href="https://example.test/book" rel="noopener noreferrer">link</a>'
      expect(editor.innerHTML).toBe(expected)
      await wrapper.get('form').trigger('submit')
      expect(wrapper.emitted('submit')?.[0]?.[1]).toMatchObject({ content: expected })
    } finally {
      if (original) Object.defineProperty(document, 'caretPositionFromPoint', original)
      else Reflect.deleteProperty(document, 'caretPositionFromPoint')
      wrapper.unmount()
    }
  })

  it('uses the literal clipboard text when no readable formatting survives', async () => {
    const wrapper = mountDialog('Before', 'html', document.body)
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()
    const editor = wrapper.get('.note-content-editor').element
    document.getSelection()!.collapse(editor, 1)
    const original = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const insert = vi.fn((_command: string, _showUI: boolean, text: string) => {
      editor.append(text)
      return true
    })
    try {
      Object.defineProperty(document, 'execCommand', { configurable: true, value: insert })
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: {
        getData: (type: string) => type === 'text/html' ? '<span><img src="draft.png"></span>' : '<draft>',
      } })
      editor.dispatchEvent(event)
      expect(insert).toHaveBeenCalledWith('insertText', false, '<draft>')
      await wrapper.get('form').trigger('submit')
      expect(wrapper.emitted('submit')?.[0]?.[1]).toMatchObject({ content: 'Before&lt;draft&gt;' })
    } finally {
      if (original) Object.defineProperty(document, 'execCommand', original)
      else Reflect.deleteProperty(document, 'execCommand')
      wrapper.unmount()
    }
  })

  it('preserves plain text markup literally during hydration',async()=>{
    const text='<b>literal text</b>'
    const wrapper=mountDialog(text,'plain')
    mountDeferredModalContent?.();await flushPromises();presentDeferredModal?.()
    await flushPromises()
    expect(wrapper.get('.note-content-editor').element.textContent).toBe(text)
    expect(wrapper.find('.note-content-editor b').exists()).toBe(false)
    wrapper.unmount()
  })
  it('hydrates existing HTML only after the Ionic modal content is presented', async () => {
    const html = '<p>Полный <strong>текст заметки</strong></p>'
    const wrapper = mountDialog(html)

    expect(wrapper.find('.note-content-editor').exists()).toBe(false)
    mountDeferredModalContent?.()
    await flushPromises()
    expect(wrapper.get('.note-content-editor').element.innerHTML).toBe('')
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()

    presentDeferredModal?.()
    await flushPromises()

    expect(wrapper.get('.note-content-editor').element.innerHTML).toBe(html)
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeUndefined()
  })

  it('does not submit before hydration and preserves content on reopen', async () => {
    const html = '<p>Содержимое после синхронизации</p>'
    const wrapper = mountDialog(html)

    mountDeferredModalContent?.()
    await flushPromises()
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()

    presentDeferredModal?.()
    await flushPromises()
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    await flushPromises()

    expect(wrapper.get('.note-content-editor').element.innerHTML).toBe(html)
    await wrapper.find('form').trigger('submit')
    expect(wrapper.emitted('submit')?.[0]?.[1]).toMatchObject({ content: html })
  })

  it('reports a completed dismiss separately from a close request', async () => {
    const wrapper = mountDialog('<p>Текст</p>')
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()

    wrapper.findComponent(DeferredIonModal).vm.$emit('didDismiss')
    await flushPromises()

    expect(wrapper.emitted('close')).toHaveLength(1)
    expect(wrapper.emitted('dismissed')).toHaveLength(1)
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined()
  })

  it('debounces encrypted-workspace autosave and emits the full note patch', async () => {
    vi.useFakeTimers()
    const wrapper = mount(NoteEditorDialog, {
      props: { open: true, note: noteFixture(), autosave: true },
      global: {
        plugins: [createPinia()],
        stubs: {
          IonModal: DeferredIonModal,
          IonContent: { template: '<div><slot /></div>' },
          IonHeader: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()
    await wrapper.get('input[name="title"]').setValue('Autosaved title')
    const editor = wrapper.get('.note-content-editor')
    editor.element.innerHTML = '<p class="imported">Autosaved body</p>'
    await editor.trigger('input')
    await flushPromises()
    expect(wrapper.emitted('autosave')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(700)
    await flushPromises()
    expect(wrapper.emitted('autosave')?.[0]).toEqual([
      'note-id',
      expect.objectContaining({ title: 'Autosaved title', content: '<p>Autosaved body</p>' }),
    ])
    expect(wrapper.emitted('autosaveStatus')?.map(([status]) => status)).toEqual(['pending', 'pending', 'saving'])
    wrapper.unmount()
  })

  it('keeps failed autosave edits open and retries before closing', async () => {
    vi.useFakeTimers()
    const wrapper = mount(NoteEditorDialog, {
      props: { open: true, note: noteFixture(), autosave: true },
      global: {
        plugins: [createPinia()],
        stubs: {
          IonModal: DeferredIonModal,
          IonContent: { template: '<div><slot /></div>' },
          IonHeader: { template: '<div><slot /></div>' },
          IonIcon: true,
          IonSpinner: true,
        },
      },
    })
    mountDeferredModalContent?.()
    await flushPromises()
    presentDeferredModal?.()
    await flushPromises()
    await wrapper.get('input[name="title"]').setValue('Retry this title')
    await vi.advanceTimersByTimeAsync(700)
    await flushPromises()
    expect(wrapper.emitted('autosave')).toHaveLength(1)

    await wrapper.setProps({ autosaveStatus: 'error' })
    expect(wrapper.get('.note-form__autosave').text()).toBe('Не удалось сохранить изменения.')
    await wrapper.get('button[aria-label="Закрыть"]').trigger('click')
    expect(wrapper.emitted('autosave')).toHaveLength(2)
    expect(wrapper.emitted('close')).toBeUndefined()
    wrapper.unmount()
  })
})
