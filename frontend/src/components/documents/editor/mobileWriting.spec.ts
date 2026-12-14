import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import { nextTick } from 'vue'
import { insertWritingSymbol } from './mobileWriting'
import NFDocumentEditor from './NFDocumentEditor.vue'

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup(cloud = true) {
  const wrapper = mount(NFDocumentEditor, {
    attachTo: document.body,
    props: { cloud, initialContent: { type: 'doc', content: [{ type: 'paragraph' }] } },
  })
  const editor = wrapper.vm.getEditor() as Editor
  return { wrapper, editor }
}

describe('mobile writing commands', () => {
  it('inserts a tab and dialogue dash with a nonbreaking space', () => {
    const { editor } = setup()
    insertWritingSymbol(editor, 'tab')
    insertWritingSymbol(editor, 'dash')
    editor.commands.insertContent('Привет')
    expect(editor.getText()).toBe('\t—\u00a0Привет')
  })

  it.each([7, 8])('avoids duplicate spaces at position %i', position => {
    const { editor } = setup()
    editor.commands.insertContent('Москва столица')
    editor.commands.setTextSelection(position)
    insertWritingSymbol(editor, 'dash')
    expect(editor.getText()).toBe('Москва — столица')
    expect(editor.state.selection.head).toBe(10)
  })

  it('puts the caret inside quotes and exits on a second tap', () => {
    const { editor } = setup()
    insertWritingSymbol(editor, 'quotes')
    editor.commands.insertContent('текст')
    insertWritingSymbol(editor, 'quotes')
    editor.commands.insertContent('!')
    expect(editor.getText()).toBe('«текст»!')
  })

  it('wraps a selection without losing marks', () => {
    const { editor } = setup()
    editor.commands.setContent('<p>а<strong>б</strong>в</p>')
    editor.commands.setTextSelection({ from: 1, to: 4 })
    insertWritingSymbol(editor, 'quotes')
    expect(editor.getText()).toBe('«абв»')
    expect(editor.getHTML()).toContain('<strong>б</strong>')
  })

  it.each([true, false])('tracks keyboard visibility for cloud=%s', async cloud => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const visual = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', visual)
    const { editor, wrapper } = setup(cloud)
    await nextTick()
    vi.spyOn(editor.view, 'hasFocus').mockReturnValue(true)
    vi.spyOn(editor.view, 'coordsAtPos').mockReturnValue({ top: 10, bottom: 30, left: 0, right: 1 })
    visual.height -= 300
    visual.dispatchEvent(new Event('resize'))
    await Promise.resolve()
    await nextTick()
    const bar = document.querySelector<HTMLElement>('.writing-keyboard')
    expect(Boolean(bar)).toBe(cloud)
    if (bar) {
      expect(bar.querySelectorAll('.writing-symbols button svg[stroke="currentColor"] path')).toHaveLength(3)
      expect(bar.style.bottom).toBe('300px')
      bar.querySelector<HTMLButtonElement>('[aria-label="Кавычки-ёлочки"]')!.click()
      expect(editor.getText()).toBe('«»')
      bar.querySelector<HTMLButtonElement>('.more')!.click()
      await nextTick()
      expect(bar.classList.contains('compact')).toBe(false)
    }
    visual.height += 300
    visual.dispatchEvent(new Event('resize'))
    await Promise.resolve()
    await nextTick()
    expect(wrapper.find('.nf-editor-toolbar').exists()).toBe(true)
  })
})
