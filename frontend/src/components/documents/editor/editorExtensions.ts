import { Extension, Mark } from '@tiptap/core'
import Color from '@tiptap/extension-color'
import FontFamily from '@tiptap/extension-font-family'
import Highlight from '@tiptap/extension-highlight'
import Subscript from '@tiptap/extension-subscript'
import Superscript from '@tiptap/extension-superscript'
import TextAlign from '@tiptap/extension-text-align'
import { FontSize, LineHeight, TextStyle } from '@tiptap/extension-text-style'
import StarterKit from '@tiptap/starter-kit'

const InsertTab = Extension.create({
  name: 'nfInsertTab',
  addKeyboardShortcuts() {
    return {
      Tab: () => this.editor.commands.insertContent({ type: 'text', text: '\t' }),
      Enter: () => {
        const { $from, empty } = this.editor.state.selection
        if (!empty || $from.parent.type.name !== 'paragraph') return false

        const leadingTabs = $from.parent.textContent.slice(0, $from.parentOffset).match(/^(\t+)/)?.[1]
        if (!leadingTabs) return false

        if (!this.editor.commands.splitBlock()) return false
        return this.editor.commands.insertContentAt(this.editor.state.selection.from, {
          type: 'text',
          text: leadingTabs,
        })
      },
    }
  },
})

// Preserve authenticated links as inert marks while editing cloud text.
const CloudLink = Mark.create({
  name: 'link',
  addAttributes: () => ({ href: {}, target: {}, rel: {}, class: {} }),
  renderHTML: () => ['span', 0],
})

export function createDocumentEditorExtensions(readOnly = false, cloud = false) {
  return [
    StarterKit.configure({
      ...(cloud ? { link: false as const } : {}),
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    ...(cloud ? [CloudLink] : []),
    TextStyle,
    FontFamily,
    FontSize,
    LineHeight.configure({ types: ['paragraph', 'heading'] }),
    Color,
    Highlight.configure({ multicolor: true }),
    Subscript,
    Superscript,
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    ...(readOnly ? [] : [InsertTab]),
  ]
}
