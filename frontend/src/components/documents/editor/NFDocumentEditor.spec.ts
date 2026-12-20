import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { createSearchIndex } from '@/search/engine'
import { documentEntry } from '@/search/materials'
import { searchResourceKey } from '@/search/navigation'
import type { SearchTarget } from '@/search/types'
import type { Editor } from '@tiptap/core'
import type { TiptapDocument } from '@/types/documents'
import NFDocumentEditor from './NFDocumentEditor.vue'

enableAutoUnmount(afterEach)

const formattedDocument: TiptapDocument = {
  type: 'doc',
  content: [{
    type: 'paragraph',
    attrs: { textAlign: 'center', lineHeight: '1.5' },
    content: [{
      type: 'text',
      text: 'Существующий текст',
      marks: [
        { type: 'bold' },
        { type: 'textStyle', attrs: { fontFamily: 'Georgia', fontSize: '18pt', color: '#336699' } },
      ],
    }],
  }],
}

type EditorExpose = {
  getEditor: () => Editor | null
  getJSON: () => TiptapDocument
  getScrollContainer: () => HTMLElement | null
  revealSelection: (focus?: boolean) => void
  setContent: (content: TiptapDocument | string, emitUpdate?: boolean) => void
}

describe('NFDocumentEditor core', () => {
  it.each([false, true])('restores a local offset after layout and yields to later navigation (cloud=%s)', async cloud => {
    vi.useFakeTimers()
    const wrapper = mount(NFDocumentEditor, {
      props: { initialContent: formattedDocument, initialView: { selection: 6, scrollTop: 870 }, cloud },
    })
    try {
      const viewport = wrapper.vm.getScrollContainer()!
      let offset = 0
      let max = 0
      Object.defineProperty(viewport, 'scrollTop', {
        get: () => offset, set: (value: number) => { offset = Math.min(max, value) },
      })
      await nextTick()
      await vi.advanceTimersByTimeAsync(65)
      expect(wrapper.vm.getLocalView()).toEqual({ selection: 6, scrollTop: 870 })
      expect(offset).toBe(0)
      max = 3000
      await vi.advanceTimersByTimeAsync(50)
      expect(offset).toBe(870)
      window.dispatchEvent(new WheelEvent('wheel'))
      viewport.scrollTop = 400
      viewport.dispatchEvent(new Event('scroll'))
      await vi.advanceTimersByTimeAsync(100)
      expect(wrapper.vm.getLocalView()).toEqual({ selection: 6, scrollTop: 400 })
      expect(wrapper.emitted('update')).toBeUndefined()
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it.each([70, 185, 500])('scrolls the editor to the rendered search hit at %i%% after layout and ignores superseded jumps', async zoom => {
    vi.useFakeTimers()
    const focus = shallowRef<SearchTarget | null>(null)
    const scope = { projectId: 'p' }
    const wrapper = mount(NFDocumentEditor, {
      attachTo: document.body,
      props: { searchScope: scope, initialContent: formattedDocument, zoom, cloud: zoom !== 70 },
      global: { provide: { [searchResourceKey]: { focus } } },
    })
    try {
      const api = wrapper.vm as unknown as EditorExpose
      const viewport = api.getScrollContainer()!
      const editor = api.getEditor()!
      const focusView = vi.spyOn(editor.view, 'focus').mockImplementation(() => undefined)
      let scrollHeight = 400
      Object.defineProperties(viewport, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => scrollHeight },
      })
      viewport.getBoundingClientRect = () => new DOMRect(0, 100, 800, 400)
      vi.spyOn(editor.view, 'coordsAtPos').mockImplementation(() => {
        const top = 100 + 1800 * zoom / 100 - viewport.scrollTop
        return { top, bottom: top + 20, left: 10, right: 12 }
      })
      focus.value = { ...scope, kind: 'document', matchedText: 'текст', title: 'Глава' }
      await nextTick()
      await vi.advanceTimersByTimeAsync(18)
      expect(viewport.scrollTop).toBe(0)
      scrollHeight = 10000
      await vi.advanceTimersByTimeAsync(48)
      expect(viewport.scrollTop).toBe(1800 * zoom / 100 - 190)
      expect(focusView).toHaveBeenCalledOnce()

      viewport.scrollTop = 55
      viewport.dispatchEvent(new Event('scroll'))
      await vi.advanceTimersByTimeAsync(20)
      expect(viewport.scrollTop).toBe(1800 * zoom / 100 - 190)
      viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      viewport.scrollTop = 85
      viewport.dispatchEvent(new Event('scroll'))
      await vi.advanceTimersByTimeAsync(20)
      expect(viewport.scrollTop).toBe(85)
      api.revealSelection()
      editor.commands.setTextSelection(1)
      await vi.advanceTimersByTimeAsync(20)
      expect(viewport.scrollTop).toBe(85)
      expect(wrapper.emitted('update')).toBeUndefined()
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('reveals the cursor through the outer Web reader when the document fills the inner viewport', async () => {
    vi.useFakeTimers()
    const outer = document.createElement('main')
    outer.style.overflowY = 'auto'
    document.body.append(outer)
    const wrapper = mount(NFDocumentEditor, { attachTo: outer, props: { initialContent: formattedDocument, readOnly: true } })
    try {
      const api = wrapper.vm as unknown as EditorExpose
      const viewport = api.getScrollContainer()!
      Object.defineProperties(viewport, { clientHeight: { value: 3000 }, scrollHeight: { value: 3000 } })
      Object.defineProperties(outer, { clientHeight: { value: 450 }, scrollHeight: { value: 3400 } })
      const view = api.getEditor()!.view
      const focus = vi.spyOn(view, 'focus')
      vi.spyOn(view, 'coordsAtPos').mockImplementation(() => ({
        top: 2000 - outer.scrollTop, bottom: 2030 - outer.scrollTop, left: 20, right: 23,
      }))
      api.revealSelection()
      await vi.advanceTimersByTimeAsync(60)
      expect(outer.scrollTop).toBe(1790)
      expect(viewport.scrollTop).toBe(0)
      expect(focus).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
      outer.remove()
      vi.useRealTimers()
    }
  })

  it('selects every indexed repeat in the same open document in any order', async () => {
    const focus = shallowRef<SearchTarget | null>(null)
    const scope = { projectId: 'p', projectName: 'Книга' }
    const initialContent: TiptapDocument = {
      type: 'doc',
      content: Array.from({ length: 60 }, () => ({
        type: 'paragraph', content: [{ type: 'text', text: 'Ёлка' }],
      })),
    }
    const search = createSearchIndex([documentEntry(scope, { id: 'd', title: 'Глава', content_json: initialContent })])
    const { hits } = search({ text: 'елка', kind: 'document', limit: 60 })
    expect(hits).toHaveLength(60)
    const wrapper = mount(NFDocumentEditor, {
      props: { searchScope: scope, initialContent },
      global: { provide: { [searchResourceKey]: { focus } } },
    })
    const editor = (wrapper.vm as unknown as EditorExpose).getEditor()!
    for (const index of [59, 0, 40, 39, 59]) {
      focus.value = hits[index]!.target
      await nextTick()
      // Each paragraph occupies four text positions and two block boundaries.
      expect(editor.state.selection).toMatchObject({ from: 6 * index + 1, to: 6 * index + 5 })
      expect(focus.value).toBeNull()
    }
    expect(wrapper.emitted('update')).toBeUndefined()
  })

  it('selects only the requested stage match across marks, whitespace and blocks without editing', async () => {
    const focus = shallowRef<SearchTarget | null>(null)
    const scope = { projectId: 'p', stageId: 's' }
    const wrapper = mount(NFDocumentEditor, {
      props: {
        searchScope: scope, readOnly: true,
        initialContent: { type: 'doc', content: [
          { type: 'paragraph', content: [
            { type: 'text', text: ' \t 📝 маяка над скалой в тумане. Три   шага до ма' },
            { type: 'text', marks: [{ type: 'bold' }], text: 'яка' },
            { type: 'hardBreak' }, { type: 'text', text: 'над\t  скалой' },
          ] },
          { type: 'paragraph', content: [{ type: 'text', text: 'в тумане' }] },
        ] },
      },
      global: { provide: { [searchResourceKey]: { focus } } },
    })
    const editor = (wrapper.vm as unknown as EditorExpose).getEditor()!
    const target = { ...scope, kind: 'document' as const, title: 'Глава', matchedText: 'маяка над скалой в ту',
      matchedOffset: '📝 маяка над скалой в тумане. Три шага до '.length }
    focus.value = { ...target, stageId: 'other' }
    await nextTick()
    expect(editor.state.selection.empty).toBe(true)
    focus.value = target
    await nextTick()
    const { from, to } = editor.state.selection
    expect(editor.state.doc.textBetween(from, to, ' ', ' ')).toBe('маяка над\t  скалой в ту')
    expect(focus.value).toBeNull()
    expect(wrapper.emitted('searchMatch')).toHaveLength(1)
    expect(wrapper.emitted('update')).toBeUndefined()
    for (const matchedOffset of [0, -1, target.matchedOffset - 1, 2000, NaN]) {
      focus.value = { ...target, matchedOffset }
      await nextTick()
      expect(editor.state.selection).toMatchObject({ from, to })
    }
    expect(wrapper.emitted('searchMatch')).toHaveLength(1)
    focus.value = { ...target, matchedOffset: 0, matchedText: '📝' }
    await nextTick()
    expect(editor.state.selection).toMatchObject({ from: 4, to: 6 })
  })

  it('preserves persisted tabs and paragraph line heights without Word sync', () => {
    const persistedDocument: TiptapDocument = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { lineHeight: '1.5' },
          content: [{ type: 'text', text: '\tПервый абзац' }],
        },
        {
          type: 'paragraph',
          attrs: { lineHeight: '2' },
          content: [{ type: 'text', text: '\tВторой абзац' }],
        },
      ],
    }
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: persistedDocument } })
    const api = wrapper.vm as unknown as EditorExpose

    const json = api.getJSON()
    expect(json.content).toHaveLength(2)
    expect(json.content?.map((node) => (node.attrs as { lineHeight?: string })?.lineHeight)).toEqual(['1.5', '2'])
    expect(json.content?.map((node) => (node.content as Array<{ text?: string }>)?.[0]?.text)).toEqual([
      '\tПервый абзац',
      '\tВторой абзац',
    ])
  })

  it('loads existing Tiptap JSON without changing its supported schema', () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: formattedDocument } })
    const api = wrapper.vm as unknown as EditorExpose

    const json = api.getJSON()
    const paragraph = json.content?.[0] as { attrs?: Record<string, unknown>; content?: Array<{ marks?: Array<{ type?: string; attrs?: Record<string, unknown> }> }> }
    expect(paragraph.attrs).toMatchObject({ textAlign: 'center', lineHeight: '1.5' })
    expect(paragraph.content?.[0]?.marks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'bold' }),
      expect.objectContaining({ type: 'textStyle', attrs: expect.objectContaining({ fontFamily: 'Georgia', fontSize: '18pt', color: '#336699' }) }),
    ]))
    expect(api.getScrollContainer()).toBe(wrapper.get('.nf-document-editor__viewport').element)
  })

  it('keeps initial content when parent persistence state changes and only replaces it explicitly', async () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: formattedDocument } })
    const api = wrapper.vm as unknown as EditorExpose
    const emptyDocument: TiptapDocument = { type: 'doc', content: [{ type: 'paragraph' }] }
    const replacement: TiptapDocument = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Явная замена' }] }],
    }

    expect(api.getEditor()?.getText()).toContain('Существующий текст')
    await wrapper.setProps({ initialContent: emptyDocument })
    expect(api.getEditor()?.getText()).toContain('Существующий текст')
    expect(JSON.stringify(api.getJSON())).toContain('Существующий текст')

    api.setContent(replacement)
    expect(api.getEditor()?.getText()).toBe('Явная замена')
    expect(api.getJSON()).toMatchObject(replacement)
  })

  it('emits the current JSON when the document changes', () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: { type: 'doc', content: [{ type: 'paragraph' }] } } })
    const api = wrapper.vm as unknown as EditorExpose
    const next: TiptapDocument = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Новый текст' }] }] }

    api.setContent(next, true)

    expect(wrapper.emitted('update')?.at(-1)?.[0]).toMatchObject(next)
  })

  it('inserts a tab character for plain Tab and leaves modified Tab untouched', async () => {
    const wrapper = mount(NFDocumentEditor, {
      props: { initialContent: { type: 'doc', content: [{ type: 'paragraph' }] } },
    })
    const api = wrapper.vm as unknown as EditorExpose
    await wrapper.vm.$nextTick()
    const editable = api.getEditor()!.view.dom

    const plainTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    editable.dispatchEvent(plainTab)
    expect(plainTab.defaultPrevented).toBe(true)
    const paragraph = api.getJSON().content?.[0] as {
      content?: Array<Record<string, unknown>>
    }
    expect(paragraph.content?.[0]).toMatchObject({
      type: 'text',
      text: '\t',
    })

    const modifiedTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    editable.dispatchEvent(modifiedTab)
    expect(modifiedTab.defaultPrevented).toBe(false)
    const unchangedParagraph = api.getJSON().content?.[0] as {
      content?: Array<Record<string, unknown>>
    }
    expect(unchangedParagraph.content?.[0]).toMatchObject({ text: '\t' })
  })

  it('repeats leading tabs after Enter', async () => {
    const wrapper = mount(NFDocumentEditor, {
      props: { initialContent: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '\tТекст' }] }] } },
    })
    const editor = (wrapper.vm as unknown as EditorExpose).getEditor()!
    editor.commands.setTextSelection(7)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    editor.view.dom.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(true)
    expect(editor.getJSON().content).toEqual([
      expect.objectContaining({ type: 'paragraph', content: [expect.objectContaining({ text: '\tТекст' })] }),
      expect.objectContaining({ type: 'paragraph', content: [expect.objectContaining({ text: '\t' })] }),
    ])
    expect(editor.state.selection.empty).toBe(true)
    expect(editor.state.selection.$from.parentOffset).toBe(1)
  })

  it('reflects the selection in the toolbar and applies formatting commands', async () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: formattedDocument } })
    const api = wrapper.vm as unknown as EditorExpose
    const editor = api.getEditor()
    expect(editor).not.toBeNull()

    editor!.commands.setTextSelection({ from: 1, to: 5 })
    await wrapper.vm.$nextTick()

    expect((wrapper.find('select[aria-label="Шрифт"]').element as HTMLSelectElement).value).toBe('Georgia')
    expect((wrapper.find('select[aria-label="Размер текста"]').element as HTMLSelectElement).value).toBe('18pt')
    expect(wrapper.find('button[aria-label="Полужирный"]').attributes('aria-pressed')).toBe('true')

    await wrapper.find('button[aria-label="Курсив"]').trigger('click')
    await wrapper.find('select[aria-label="Межстрочный интервал"]').setValue('2')
    await wrapper.find('button[aria-label="По правому краю"]').trigger('click')

    const json = api.getJSON()
    const paragraph = json.content?.[0] as { attrs?: Record<string, unknown>; content?: Array<{ marks?: Array<{ type?: string }> }> }
    expect(paragraph.attrs).toMatchObject({ textAlign: 'right', lineHeight: '2' })
    expect(paragraph.content?.[0]?.marks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'italic' })]))
  })

  it('shows effective defaults, explicit caret styles, and blank values only for mixed selections', async () => {
    const styleDocument: TiptapDocument = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Обычный' }] },
        {
          type: 'paragraph',
          content: [{
            type: 'text',
            text: 'Стиль',
            marks: [{ type: 'textStyle', attrs: { fontFamily: 'Georgia', fontSize: '18pt' } }],
          }],
        },
      ],
    }
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: styleDocument } })
    const editor = (wrapper.vm as unknown as EditorExpose).getEditor()!
    const textPositions = new Map<string, number>()
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text) textPositions.set(node.text, position)
    })
    await wrapper.vm.$nextTick()
    const font = wrapper.find('select[aria-label="Шрифт"]')
    const size = wrapper.find('select[aria-label="Размер текста"]')
    const lineHeight = wrapper.find('select[aria-label="Межстрочный интервал"]')

    editor.commands.setTextSelection((textPositions.get('Обычный') ?? 0) + 1)
    await wrapper.vm.$nextTick()
    expect((font.element as HTMLSelectElement).value).toBe('Arial')
    expect((size.element as HTMLSelectElement).value).toBe('12pt')
    expect((lineHeight.element as HTMLSelectElement).value).toBe('1.5')

    editor.commands.setTextSelection((textPositions.get('Стиль') ?? 0) + 1)
    await wrapper.vm.$nextTick()
    expect((font.element as HTMLSelectElement).value).toBe('Georgia')
    expect((size.element as HTMLSelectElement).value).toBe('18pt')

    editor.commands.setTextSelection({
      from: textPositions.get('Обычный') ?? 1,
      to: (textPositions.get('Стиль') ?? 1) + 'Стиль'.length,
    })
    await wrapper.vm.$nextTick()
    expect((font.element as HTMLSelectElement).value).toBe('')
    expect((size.element as HTMLSelectElement).value).toBe('')
  })

  it('renders toolbar action buttons with consistently scalable icons', async () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: formattedDocument } })
    await wrapper.vm.$nextTick()

    const actionButtons = wrapper.findAll('.nf-editor-toolbar button')
    expect(actionButtons.length).toBeGreaterThan(0)
    expect(actionButtons.every((button) => button.find('svg').exists())).toBe(true)
  })

  it('converts imported Word HTML into DOCX-compatible JSON attributes', () => {
    const wrapper = mount(NFDocumentEditor, { props: { initialContent: { type: 'doc', content: [{ type: 'paragraph' }] } } })
    const api = wrapper.vm as unknown as EditorExpose

    api.setContent(
      '<h2 style="text-align: center; line-height: 2"><span style="font-family: Georgia; font-size: 18pt; color: #336699"><strong><u>Заголовок</u></strong></span></h2><p><mark style="background-color: #ffff00"><sup>Текст</sup></mark></p>',
      false,
    )

    const json = api.getJSON()
    expect(json.content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 2, textAlign: 'center', lineHeight: '2' },
      content: [{
        text: 'Заголовок',
        marks: expect.arrayContaining([
          expect.objectContaining({ type: 'bold' }),
          expect.objectContaining({ type: 'underline' }),
          expect.objectContaining({ type: 'textStyle', attrs: expect.objectContaining({ fontFamily: 'Georgia', fontSize: '18pt', color: '#336699' }) }),
        ]),
      }],
    })
    expect(json.content?.[1]).toMatchObject({
      type: 'paragraph',
      content: [{
        text: 'Текст',
        marks: expect.arrayContaining([
          expect.objectContaining({ type: 'highlight', attrs: expect.objectContaining({ color: '#ffff00' }) }),
          expect.objectContaining({ type: 'superscript' }),
        ]),
      }],
    })
  })

  it('does not center an early caret but positions a lower caret immediately on Typewriter activation', async () => {
    const wrapper = mount(NFDocumentEditor, {
      props: { initialContent: formattedDocument, zoom: 100, typewriterMode: false },
    })
    const api = wrapper.vm as unknown as EditorExpose
    const container = api.getScrollContainer()!
    let scrollTop = 0
    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: 900 },
      clientHeight: { configurable: true, value: 600 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = value },
      },
    })
    container.getBoundingClientRect = () => new DOMRect(0, 100, 900, 600)
    const coords = vi.spyOn(api.getEditor()!.view, 'coordsAtPos')
    coords.mockReturnValue({ top: 180, bottom: 200, left: 0, right: 1 })
    const animationFrames: FrameRequestCallback[] = []
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrames.push(callback)
      return animationFrames.length
    })

    await wrapper.setProps({ typewriterMode: true })
    await wrapper.vm.$nextTick()
    animationFrames.shift()?.(0)
    expect(scrollTop).toBe(0)

    await wrapper.setProps({ typewriterMode: false })
    coords.mockReturnValue({ top: 500, bottom: 520, left: 0, right: 1 })
    await wrapper.setProps({ typewriterMode: true })
    await wrapper.vm.$nextTick()
    animationFrames.shift()?.(0)
    expect(scrollTop).toBe(110)

    requestFrame.mockRestore()
    coords.mockRestore()
  })
})
