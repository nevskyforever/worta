import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { shallowRef } from 'vue'
import { expect, it, vi } from 'vitest'
import NFDocumentEditor from '@/components/documents/editor/NFDocumentEditor.vue'
import { workPositionsKey, type WorkPositions } from '@/cloud/workPositions'
import { searchResourceKey } from '@/search/navigation'
import type { SearchTarget } from '@/search/types'
import { projectFixture } from '@/test/fixtures'
import { documentViewsKey } from './documentViewState'
import BrowserDocumentEditor from './BrowserDocumentEditor.vue'

const initial = {
  kind: 'document' as const, projectId: 'p', stageId: 's', cursor: 15, eventId: 'write-16', title: 'Глава',
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Туман над рекой.' }] }] },
}

async function setup(load: WorkPositions['load'], versionId = 'v10', accountId?: string) {
  const viewKey = JSON.stringify([null, 'p', 's'])
  const views = new Map([[viewKey, { versionId, selection: 2, scrollTop: 140, zoom: 120, typewriterMode: false }]])
  const focus = shallowRef<SearchTarget | null>(null)
  const save = vi.fn().mockResolvedValue(undefined)
  const persist = vi.fn().mockResolvedValue(true)
  const wrapper = mount(BrowserDocumentEditor, {
    props: { accountId, versionId: 'v15', initial, title: 'Глава', entity: projectFixture(), persist,
      exists: true, recordable: true, busy: false, failed: false },
    global: { plugins: [createPinia()], provide: {
      [documentViewsKey]: views, [searchResourceKey]: { focus }, [workPositionsKey]: { load, save },
    } },
  })
  await flushPromises()
  const component = wrapper.getComponent(NFDocumentEditor)
  const editor = component.vm.getEditor()!
  return { wrapper, editor, focus, component, persist, save }
}

it('restores a newer version and saves the cursor captured before a delayed acknowledgement', async () => {
  const { wrapper, editor, component, persist, save } = await setup(async () => ({ kind: 'document', selection: 12 }))
  try {
    expect(editor.state.selection.from).toBe(12)
    expect(component.props('zoom')).toBe(120)
    expect(persist).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    editor.commands.insertContent('А')
    const atSave = editor.state.selection.head
    let finish!: (ok: boolean) => void
    persist.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const saving = wrapper.vm.flush()
    expect(save).not.toHaveBeenCalled()
    editor.commands.setTextSelection(1)
    await wrapper.setProps({ versionId: 'write-16', initial: { ...initial, eventId: 'write-17', cursor: 16 } })
    finish(true)
    expect(await saving).toBe(true)
    expect(save).toHaveBeenCalledExactlyOnceWith('write-16', { kind: 'document', selection: atSave })
    expect(editor.state.selection.from).toBe(1)
  } finally { wrapper.unmount() }
})

it('preserves local navigation of the same version and never publishes an unconfirmed edit', async () => {
  const load = vi.fn().mockResolvedValue({ kind: 'document', selection: 12 })
  const { wrapper, editor, persist, save } = await setup(load, 'v15')
  try {
    expect(editor.state.selection.from).toBe(2)
    expect(load).not.toHaveBeenCalled()
    editor.commands.insertContent('А')
    persist.mockResolvedValue(false)
    expect(await wrapper.vm.flush()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  } finally { wrapper.unmount() }
})

it('retries only the pending document event, waits for connectivity and stops on unmount', async () => {
  const { wrapper, editor, persist } = await setup(async () => null)
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await wrapper.setProps({ retryable: true, failed: true })
    persist.mockResolvedValue(false)
    editor.commands.insertContent('А')
    await wrapper.vm.flush()
    await vi.advanceTimersByTimeAsync(15000)
    expect(persist).toHaveBeenCalledTimes(3)
    window.dispatchEvent(new Event('online'))
    await flushPromises()
    expect(persist).toHaveBeenCalledTimes(4)
    for (const [edit] of persist.mock.calls) expect(edit).toBe(persist.mock.calls[0]![0])
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true])
    wrapper.unmount()
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(persist).toHaveBeenCalledTimes(4)
  } finally { vi.useRealTimers() }
})

it('resumes a dirty revision once another writer becomes idle', async () => {
  const { wrapper, editor, persist } = await setup(async () => null)
  try {
    await wrapper.setProps({ busy: true })
    editor.commands.insertContent('А')
    expect(await wrapper.vm.flush()).toBe(false)
    expect(persist).not.toHaveBeenCalled()
    await wrapper.setProps({ busy: false })
    await flushPromises()
    expect(persist).toHaveBeenCalledOnce()
    expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false])
  } finally { wrapper.unmount() }
})

it.each(['search', 'interaction', 'edit'])('ignores a late position after %s', async action => {
  let finish!: (position: {kind: 'document'; selection: number}) => void
  const { wrapper, editor, focus } = await setup(() => new Promise(resolve => { finish = resolve }))
  try {
    if (action === 'search') focus.value = { ...initial, matchedText: 'рекой', matchedOffset: 10 }
    if (action === 'interaction') window.dispatchEvent(new Event('wheel'))
    if (action === 'edit') editor.commands.insertContent('А')
    await flushPromises()
    const prior = editor.state.selection
    if (action === 'search') expect(prior).toMatchObject({ from: 11, to: 16 })
    finish({ kind: 'document', selection: 8 })
    await flushPromises()
    expect(editor.state.selection.eq(prior)).toBe(true)
  } finally { wrapper.unmount() }
})

it('remembers the last local view on backgrounding and restores it in a fresh tab for this account only', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: values.get.bind(values), setItem: values.set.bind(values) })
  const load = vi.fn().mockResolvedValue(null)
  const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    const first = await setup(load, undefined, 'account')
    first.editor.commands.setTextSelection({ from: 3, to: 10 })
    first.component.vm.getScrollContainer()!.scrollTop = 321
    document.dispatchEvent(new Event('visibilitychange'))
    expect(JSON.parse(values.get('worta:editor-view:["account","p","s"]')!)).toEqual({
      version: 1, selection: 10, scrollTop: 321, versionId: 'v15', typewriterMode: false, zoom: 100,
    })
    expect(first.persist).not.toHaveBeenCalled()
    expect(first.save).not.toHaveBeenCalled()
    first.wrapper.unmount()
    load.mockClear()
    const second = await setup(load, undefined, 'account')
    expect(second.editor.state.selection.head).toBe(10)
    expect(load).not.toHaveBeenCalled()
    // Close before the first layout frame without losing the target offset.
    second.wrapper.unmount()
    expect(JSON.parse(values.get('worta:editor-view:["account","p","s"]')!).scrollTop).toBe(321)
    const other = await setup(load, undefined, 'other')
    expect(other.editor.state.selection.head).toBe(1)
    expect(load).toHaveBeenCalledOnce()
    other.wrapper.unmount()
  } finally {
    hidden.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('records a same-length revision once after confirmed progress and ignores formatting', async () => {
  const { wrapper, editor } = await setup(async () => null)
  try {
    const title = 'Туман над рекой.'
    await wrapper.setProps({ trackActivity: true, entity: projectFixture({ total: title.length }) })
    const record = () => wrapper.findAll('button').find(button => button.text().includes('Добавить запись'))!
    editor.commands.setTextSelection({ from: 1, to: 5 })
    editor.commands.toggleBold()
    await flushPromises()
    expect(record().attributes('disabled')).toBeDefined()
    editor.commands.insertContentAt({ from: 1, to: 2 }, 'Р')
    expect(await wrapper.vm.flush()).toBe(true)
    await flushPromises()
    expect(record().attributes('disabled')).toBeUndefined()
    await record().trigger('click')
    await flushPromises()
    expect(wrapper.emitted('record')).toEqual([[title.length, 1]])
    await wrapper.setProps({ failed: true })
    expect(record().attributes('disabled')).toBeUndefined()
    await wrapper.setProps({ failed: false, recorded: true })
    expect(record().attributes('disabled')).toBeDefined()
    editor.commands.insertContentAt({ from: 1, to: 2 }, 'Т')
    await flushPromises()
    expect(record().attributes('disabled')).toBeUndefined()
  } finally { wrapper.unmount() }
})
