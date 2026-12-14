import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'

export function insertWritingSymbol(editor: Editor, symbol: 'tab' | 'dash' | 'quotes') {
  const { tr, selection } = editor.state
  if (!(selection instanceof TextSelection) || !editor.isEditable) return
  const { from, to, $from, $to, empty } = selection
  const before = $from.parent.textBetween(0, $from.parentOffset, '', '\n')
  const after = $to.parent.textBetween($to.parentOffset, $to.parent.content.size, '', '\n')
  let caret: number
  if (symbol === 'quotes') {
    if (!empty) {
      // Insert from right to left so marks and paragraph boundaries stay intact.
      tr.insertText('»', to, to).insertText('«', from, from)
      caret = to + 2
    } else if (before.lastIndexOf('«') > before.lastIndexOf('»') && /^[^«»]*»/.test(after)) {
      caret = from + after.indexOf('»') + 1
    } else {
      tr.insertText('«»')
      caret = from + 1
    }
  } else {
    const start = !before.split('\n').pop()?.trim()
    const space = start ? '\u00a0' : ' '
    const prefix = start || /\s$/.test(before) ? '' : ' '
    const reuseSpace = /^[ \u00a0]/.test(after)
    const value = symbol === 'tab' ? '\t' : prefix + '—' + space
    tr.insertText(value, from, to + Number(symbol === 'dash' && reuseSpace))
    caret = from + value.length
  }
  tr.setSelection(TextSelection.create(tr.doc, caret))
  editor.view.dispatch(tr.scrollIntoView())
  editor.view.focus()
}
