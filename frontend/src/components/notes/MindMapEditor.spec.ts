import {mount,flushPromises} from '@vue/test-utils'
import {createPinia} from 'pinia'
import {describe,it,expect,vi} from 'vitest'
import MindMapEditor from './MindMapEditor.vue'
import {mindMapFixture} from '@/test/noteFixtures'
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
