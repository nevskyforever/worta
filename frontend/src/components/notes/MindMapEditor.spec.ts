import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {mount,flushPromises} from '@vue/test-utils'
import {createPinia} from 'pinia'
import {beforeEach,describe,it,expect,vi} from 'vitest'
import MindMapEditor from './MindMapEditor.vue'
import {mindMapFixture} from '@/test/noteFixtures'
import { useThemeStore } from '@/stores/theme'
import type { MapViewport } from '@/search/mapViewport'
import type { JsonObject, MindMapResponse } from '@/types/notes'

const positions = vi.hoisted(() => ({
  rememberMapView: vi.fn<(map: MindMapResponse, view: MapViewport) => void>(),
  loadMapViewport: vi.fn<(map: MindMapResponse, signal: AbortSignal) => Promise<MapViewport | null>>(),
  saveMapViewport: vi.fn<(map: MindMapResponse, view: MapViewport, previous: MindMapResponse) => Promise<void>>(),
}))
vi.mock('@/cloud/workPositions', () => ({ useMapViewport: () => positions }))
beforeEach(() => {
  positions.rememberMapView.mockReset()
  positions.loadMapViewport.mockReset().mockResolvedValue(null)
  positions.saveMapViewport.mockReset().mockResolvedValue(undefined)
})

it('updates the displayed map in place when the application theme changes', async () => {
  const pinia = createPinia()
  const theme = useThemeStore(pinia)
  theme.preference = 'light'
  const map = mindMapFixture()
  const persist = vi.fn()
  const wrapper = mount(MindMapEditor, {
    props: { map, persist, importXMind: vi.fn(), workspace: true },
    global: { plugins: [pinia], stubs: { IonIcon: true, IonSpinner: true } },
  })
  const bridge = {
    initialize: vi.fn(), setAppearance: vi.fn(), getDataString: () => JSON.stringify(map.data),
    takeEvents: () => '[]',
  }
  try {
    const frame = wrapper.get('iframe')
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    expect(bridge.initialize).toHaveBeenCalledWith(expect.objectContaining({
      appearance: expect.objectContaining({ type: 'light' }),
    }))
    theme.preference = 'dark'
    await flushPromises()
    expect(bridge.setAppearance).toHaveBeenCalledWith(expect.objectContaining({ type: 'dark' }))
    expect(bridge.initialize).toHaveBeenCalledOnce()
  } finally { wrapper.unmount() }
  expect(persist).not.toHaveBeenCalled()
})

it.each(['poll', 'pagehide', 'hidden', 'unmount'])('keeps a navigation-only view on %s without saving a map', async action => {
  vi.useFakeTimers()
  const map = mindMapFixture({ read_only: action === 'poll' })
  const persist = vi.fn()
  const viewport = { x: 100, y: -30, scale: 0.75, nodeId: 'root-id', branchId: null }
  const events: unknown[] = [{ type: 'ready' }]
  const wrapper = mount(MindMapEditor, {
    props: { map, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.find('iframe')
    const bridge = {
      initialize: vi.fn(), getDataString: () => JSON.stringify(map.data),
      takeEvents: () => JSON.stringify(events.splice(0)),
    }
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    expect(positions.rememberMapView).not.toHaveBeenCalled()
    events.push({ type: 'viewport', viewport })
    if (action === 'poll') await vi.advanceTimersByTimeAsync(150)
    if (action === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (action === 'hidden') {
      const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try { document.dispatchEvent(new Event('visibilitychange')) } finally { hidden.mockRestore() }
    }
    if (action !== 'unmount') expect(positions.rememberMapView).toHaveBeenCalledOnce()
  } finally { wrapper.unmount(); vi.useRealTimers() }
  expect(positions.rememberMapView).toHaveBeenCalledExactlyOnceWith(map, viewport)
  expect(positions.loadMapViewport.mock.calls[0]![1].aborted).toBe(true)
  expect(positions.saveMapViewport).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
  expect(wrapper.emitted('changed') ?? []).not.toContainEqual([true])
})

describe('editor lifetime map CAS',()=>{
 it('keeps the originally rendered heads across a background refresh and advances them only after save',async()=>{
  vi.useFakeTimers()
  const original={owner:{heads:['A']}},fresh={owner:{heads:['B']}},next={owner:{heads:['C']}}
  const map=mindMapFixture({expected_heads:original});const persist=vi.fn(async()=>({...map,expected_heads:next}))
  const wrapper=mount(MindMapEditor,{props:{map,persist,importXMind:vi.fn()},global:{plugins:[createPinia()],stubs:{IonIcon:true,IonSpinner:true}}})
  const frame=wrapper.find('iframe');let events:Array<{type:string;payload?:string}>=[{type:'ready'}];const takeEvents=()=>{const out=JSON.stringify(events);events=[];return out}
  Object.defineProperty(frame.element,'contentWindow',{value:{nfprogressMindMap:{initialize:vi.fn(),getDataString:()=>null,takeEvents},addEventListener:vi.fn(),removeEventListener:vi.fn()},configurable:true})
  await frame.trigger('load');await wrapper.setProps({map:{...map,expected_heads:fresh}})
  events=[{type:'save',payload:JSON.stringify({nodeData:{id:'root',topic:'First edit',children:[]}})}];await vi.advanceTimersByTimeAsync(150);await flushPromises()
  expect(persist).toHaveBeenLastCalledWith(expect.anything(),{projectId:map.project_id,stageId:map.stage_id},original)
  events=[{type:'save',payload:JSON.stringify({nodeData:{id:'root',topic:'Second edit',children:[]}})}];await vi.advanceTimersByTimeAsync(150);await flushPromises()
  expect(persist).toHaveBeenLastCalledWith(expect.anything(),expect.anything(),next)
  wrapper.unmount();vi.useRealTimers()
 })
})

it('persists undo during a delayed cloud save and leaves the next edit focused', async () => {
  vi.useFakeTimers()
  const map = mindMapFixture()
  const initial = map.data!
  const changed = { nodeData: { id: 'root-id', topic: 'Changed', children: [] } }
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const persist = vi.fn(async (data: typeof initial) => {
    await delayed
    return { ...map, data }
  })
  const wrapper = mount(MindMapEditor, {
    props: { map, cloud: true, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.find('iframe')
    const events = [{ type: 'ready', payload: '' }]
    const getDataString = vi.fn<() => string | null>(() => JSON.stringify(initial))
    const takeEvents = () => JSON.stringify(events.splice(0))
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: { initialize: vi.fn(), getDataString, takeEvents },
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    for (const data of [changed, initial, initial]) {
      events.push({ type: 'save', payload: JSON.stringify(data) })
      await vi.advanceTimersByTimeAsync(150)
    }
    expect(persist).toHaveBeenCalledTimes(1)
    getDataString.mockReturnValue(null)
    release()
    await flushPromises()
    expect(persist.mock.calls.map(([data]) => data)).toEqual([changed, initial])
    expect(persist).toHaveBeenNthCalledWith(2, initial, expect.anything(), undefined, changed)
    expect(getDataString).toHaveBeenLastCalledWith(false)
    expect(wrapper.emitted('changed')).toBeUndefined()
    getDataString.mockReturnValue(JSON.stringify(initial))
    events.push({ type: 'save', payload: JSON.stringify(initial) })
    await vi.advanceTimersByTimeAsync(150)
    expect(wrapper.emitted('changed')).toEqual([[false]])
    expect(persist).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
    vi.useRealTimers()
  }
})

it.each([true, false])('waits for the Desktop map write before opening a search result (existing map %s)', async existing => {
  const map = mindMapFixture(existing ? {} : { data: null })
  const changed = { nodeData: { id: 'root-id', topic: 'Draft', children: [] } }
  const payload = JSON.stringify(changed)
  const persist = vi.fn(async () => ({ ...map, data: { ...changed, normalized: true } })).mockRejectedValueOnce(new Error('save'))
  const wrapper = mount(MindMapEditor, {
    props: { map, persist, importXMind: vi.fn(), focusNodeId: 'root-id' },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.find('iframe')
    const events = [{ type: 'ready', payload: '' }]
    let rendered = JSON.stringify({ ...map.data, defaults: true })
    const bridge = {
      initialize: vi.fn(), getDataString: () => rendered,
      takeEvents: () => JSON.stringify(events.splice(0)),
      saveNow: () => events.push({ type: 'save', payload: rendered }),
      focusNode: vi.fn(),
    }
    let afterCenter!: () => void
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      requestAnimationFrame: (cb: () => void) => { afterCenter = cb },
    } })
    await frame.trigger('load')
    expect(bridge.focusNode).not.toHaveBeenCalled()
    expect(positions.loadMapViewport).not.toHaveBeenCalled()
    afterCenter()
    expect(bridge.focusNode).toHaveBeenCalledWith('root-id')
    expect(await wrapper.vm.saveBeforeSwitch()).toBe(true)
    expect(persist).not.toHaveBeenCalled()
    rendered = payload
    expect(await wrapper.vm.saveBeforeSwitch()).toBe(false)
    expect(await wrapper.vm.saveBeforeSwitch()).toBe(true)
    expect(await wrapper.vm.saveBeforeSwitch()).toBe(true)
  } finally { wrapper.unmount() }
  expect(persist).toHaveBeenCalledTimes(2)
})

it.each([true, false])('pairs the saved position with its confirmed map revision (cloud %s)', async cloud => {
  const map = mindMapFixture({ expected_heads: { heads: ['initial'] } })
  const first = { x: 12, y: -7, scale: 1, nodeId: 'root-id', branchId: null }
  const second = { ...first, x: -40, scale: 0.5 }
  const data = (topic: string) => ({ nodeData: { id: 'root-id', topic, children: [] } })
  const revision = (data: JsonObject, id: string) => ({
    ...map, data: cloud ? data : { ...data, normalized: true }, expected_heads: { heads: [id] },
  })
  let release!: () => void
  const ack = new Promise<void>(resolve => { release = resolve })
  const persist = vi.fn(async (data: JsonObject) => revision(data, 'next'))
    .mockImplementationOnce(async data => { await ack; return revision(data, 'first') })
  positions.loadMapViewport.mockResolvedValue(first)
  positions.saveMapViewport.mockRejectedValueOnce(new Error('unavailable'))
  const wrapper = mount(MindMapEditor, {
    props: { map, cloud, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.find('iframe')
    let payload = JSON.stringify(map.data), viewport = first
    const events: unknown[] = [{ type: 'ready' }]
    const bridge = {
      initialize: vi.fn(), restoreViewport: vi.fn(), getDataString: () => payload,
      takeEvents: () => JSON.stringify(events.splice(0)),
      saveNow: () => events.push({ type: 'save', payload, viewport }),
    }
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    await flushPromises()
    expect(bridge.initialize).toHaveBeenCalledWith(expect.objectContaining({ trackViewport: true }))
    expect(bridge.restoreViewport).toHaveBeenCalledWith(first)
    wrapper.vm.saveNow()
    expect(persist).not.toHaveBeenCalled()
    payload = JSON.stringify(data('First'))
    wrapper.vm.saveNow()
    await wrapper.setProps({ map: revision(data('Elsewhere'), 'background') })
    payload = JSON.stringify(data('Next'))
    viewport = second
    wrapper.vm.saveNow()
    const later = { ...second, x: 42 }
    events.push({ type: 'viewport', viewport: later })
    window.dispatchEvent(new Event('pagehide'))
    expect(positions.saveMapViewport).not.toHaveBeenCalled()
    release()
    await flushPromises()
    const saved = revision(data('First'), 'first')
    expect(positions.saveMapViewport.mock.calls).toEqual([
      [saved, first, map], [revision(data('Next'), 'next'), second, saved],
    ])
    expect(positions.rememberMapView).toHaveBeenLastCalledWith(revision(data('Next'), 'next'), later)
    expect(wrapper.find('.mindmap-editor__error').exists()).toBe(false)
    viewport = first
    wrapper.vm.saveNow()
    await flushPromises()
    expect(persist).toHaveBeenCalledTimes(2)
    payload = JSON.stringify(data('Rejected'))
    persist.mockRejectedValueOnce(new Error('rejected'))
    wrapper.vm.saveNow()
    await flushPromises()
    expect(positions.saveMapViewport).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.mindmap-editor__error').exists()).toBe(true)
  } finally { wrapper.unmount() }
})

it.each(['search', 'close'])('ignores a late position response after %s', async action => {
  const map = mindMapFixture()
  let release!: (view: MapViewport) => void
  positions.loadMapViewport.mockImplementation(() => new Promise(resolve => { release = resolve }))
  const persist = vi.fn()
  const wrapper = mount(MindMapEditor, {
    props: { map, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  const frame = wrapper.find('iframe')
  const bridge = {
    initialize: vi.fn(), focusNode: vi.fn(), restoreViewport: vi.fn(),
    getDataString: () => JSON.stringify({ ...map.data, defaults: true }),
    takeEvents: () => '[{"type":"ready"}]',
  }
  Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
    nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } })
  await frame.trigger('load')
  const [, signal] = positions.loadMapViewport.mock.calls[0]!
  if (action === 'search') {
    await wrapper.setProps({ focusNodeId: 'root-id' })
    expect(bridge.focusNode).toHaveBeenCalledWith('root-id')
  } else wrapper.unmount()
  expect(signal.aborted).toBe(true)
  release({ x: 5, y: 10, scale: 1, nodeId: null, branchId: null })
  await flushPromises()
  expect(bridge.restoreViewport).not.toHaveBeenCalled()
  if (action === 'search') wrapper.unmount()
  expect(persist).not.toHaveBeenCalled()
})

it('keeps a rejected autosave visible when the tab switch flushed the same edit', async () => {
  const map = mindMapFixture()
  const changed = { nodeData: { id: 'root', topic: 'Draft', children: [] } }
  const payload = JSON.stringify(changed)
  let reject!: (error: Error) => void
  const persist = vi.fn(async () => ({ ...map, data: changed }))
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  const wrapper = mount(MindMapEditor, {
    props: { map, cloud: true, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.find('iframe')
    const events = [{ type: 'ready', payload: '' }]
    const bridge = {
      initialize: vi.fn(), getDataString: vi.fn(() => payload).mockReturnValueOnce(JSON.stringify(map.data)),
      takeEvents: () => JSON.stringify(events.splice(0)),
      saveNow: () => events.push({ type: 'save', payload }),
    }
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    wrapper.vm.saveNow()
    const switching = wrapper.vm.saveBeforeSwitch()
    reject(new Error('503'))
    expect(await switching).toBe(false)
    expect(persist).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.mindmap-editor__error').exists()).toBe(true)
    expect(await wrapper.vm.saveBeforeSwitch()).toBe(true)
    expect(persist).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
  }
})

it('loads the map document, controls and relative modules from one versioned directory', () => {
  const wrapper = mount(MindMapEditor, {
    props: { map: mindMapFixture(), mobile: true, cloud: true, workspace: true, persist: vi.fn(), importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const url = new URL(wrapper.get('iframe').element.src)
    expect(url.pathname).toMatch(/^\/mindmap-assets\/[a-f0-9]{20}\/index\.html$/)
    const asset = (name: string) => {
      const path = new URL(name, url).pathname
      expect(path).toBe(url.pathname.replace('index.html', name))
      const bytes = readFileSync(resolve('public', '.' + path))
      expect(bytes.equals(readFileSync(resolve('../mindmap_assets', name)))).toBe(true)
      return bytes.toString()
    }
    const html = asset('index.html')
    expect(html).toContain('src="app.js"')
    expect(html).toContain('href="MindElixir.css"')
    asset('MindElixir.css')
    const script = asset('app.js')
    for (const name of ['viewport.js', 'MindElixir.js', 'i18n.js']) {
      expect(script).toContain(`'./${name}'`)
      asset(name)
    }
  } finally { wrapper.unmount() }
})

it.each([false, true])('floats node controls over the editable workspace without switching to phone layout (cloud %s)', async cloud => {
  vi.useFakeTimers()
  const map = mindMapFixture()
  const persist = vi.fn()
  const wrapper = mount(MindMapEditor, {
    props: { map, cloud, workspace: true, persist, importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.get('iframe')
    let editing = false
    let editable = false
    const bridge = {
      initialize: vi.fn(), getDataString: () => JSON.stringify(map.data), takeEvents: () => '[]',
      nodeControls: () => ({
        editable, editing, branch: editable, note: false,
        labels: { addChild: 'Child', addSibling: 'Sibling', addParent: 'Parent', removeNode: 'Remove' },
      }),
      nodeAction: vi.fn((action: string) => { editing = action === 'edit' }),
    }
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    const panel = wrapper.get('.node-controls--floating')
    expect(panel.findAll('button')).toHaveLength(7)
    expect(panel.get('.remove').attributes('disabled')).toBeDefined()
    editable = true
    await vi.advanceTimersByTimeAsync(150)
    expect(panel.get('.child').attributes('aria-label')).toBe('Child')
    const actions = ['edit', 'done', 'child', 'sibling', 'parent', 'undo', 'redo', 'remove']
    for (const action of actions) {
      await panel.get('.' + action).trigger('click')
      expect(wrapper.find('.editing-node, .mobile-map').exists()).toBe(false)
      expect(wrapper.get('iframe').element).toBe(frame.element)
    }
    expect(bridge.nodeAction.mock.calls.flat()).toEqual(actions)
    await wrapper.setProps({ workspace: false })
    expect(wrapper.find('.node-controls').exists()).toBe(false)
    await wrapper.setProps({ workspace: true, secureReadOnly: true })
    expect(wrapper.find('.node-controls').exists()).toBe(false)
    await wrapper.setProps({ secureReadOnly: false, map: { ...map, read_only: true } })
    expect(wrapper.find('.node-controls').exists()).toBe(false)
    expect(persist).not.toHaveBeenCalled()
  } finally { wrapper.unmount(); vi.useRealTimers() }
})

it('keeps mobile status at the top and fits node editing to the visible keyboard viewport', async () => {
  vi.useFakeTimers()
  const visual = Object.assign(new EventTarget(), { height: 410, offsetTop: 16 })
  vi.stubGlobal('visualViewport', visual)
  const map = mindMapFixture()
  const wrapper = mount(MindMapEditor, {
    props: { map, cloud: true, mobile: true, workspace: true, persist: vi.fn(), importXMind: vi.fn() },
    global: { plugins: [createPinia()], stubs: { IonIcon: true, IonSpinner: true } },
  })
  try {
    const frame = wrapper.get('iframe')
    const events = [{ type: 'ready' }, { type: 'changed' }]
    let editing = false
    const bridge = {
      initialize: vi.fn(), getDataString: () => JSON.stringify(map.data),
      takeEvents: () => JSON.stringify(events.splice(0)),
      nodeControls: () => ({ editable: true, branch: false, editing, labels: {} }),
      nodeAction: vi.fn((action: string) => { editing = action === 'edit' }),
      revealInput: vi.fn(),
    }
    Object.defineProperty(frame.element, 'contentWindow', { configurable: true, value: {
      nfprogressMindMap: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    } })
    await frame.trigger('load')
    expect(wrapper.get('.mindmap-editor__status').text()).toContain('несохранённые')
    expect(wrapper.find('.node-controls--floating').exists()).toBe(false)
    expect(wrapper.get('.node-controls .remove').attributes('disabled')).toBeDefined()
    // A double tap inside the iframe opens the keyboard without a toolbar click.
    editing = true
    await vi.advanceTimersByTimeAsync(150)
    await flushPromises()
    expect(wrapper.findAll('.editing-node .node-controls button')).toHaveLength(7)
    expect(wrapper.get('.editing-node').attributes('style')).toContain('height: 410px')
    expect(wrapper.get('.mindmap-editor__status').text()).toContain('несохранённые')
    visual.height = 320
    visual.dispatchEvent(new Event('resize'))
    await vi.advanceTimersByTimeAsync(20)
    expect(wrapper.get('.editing-node').attributes('style')).toContain('height: 320px')
    expect(bridge.revealInput).toHaveBeenCalled()
    await wrapper.get('.node-controls .done').trigger('click')
    expect(wrapper.find('.editing-node').exists()).toBe(false)
    expect(wrapper.get('.mindmap-editor__status').text()).toContain('несохранённые')
    await wrapper.get('.node-controls .edit').trigger('click')
    expect(wrapper.find('.editing-node .node-controls .done').exists()).toBe(true)
    await wrapper.get('.node-controls .done').trigger('click')
    await wrapper.setProps({ map: { ...map, read_only: true } })
    expect(wrapper.find('.node-controls').exists()).toBe(false)
  } finally { wrapper.unmount(); vi.unstubAllGlobals(); vi.useRealTimers() }
})
