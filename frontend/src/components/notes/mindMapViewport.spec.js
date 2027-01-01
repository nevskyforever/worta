import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeMindMapData } from '@/core/mindmap/normalization'

// Use the shipped iframe bridge and Mind Elixir in jsdom, supplying only
// the layout measurements that jsdom does not calculate.
let bridge
let width
let layouts
class Matrix {
  constructor(transform) {
    const [, x, y, scale] = transform.match(/translate3d\(([^,]+)px,\s*([^,]+)px,\s*0\) scale\(([^)]+)\)/)
    this.m41 = Number(x)
    this.m42 = Number(y)
    this.scale = Number(scale)
  }
}
const map = {
  nodeData: { id: 'root', topic: 'Root', children: [
    { id: 'branch', topic: 'Branch', expanded: false, children: [
      { id: 'child', topic: 'Child', expanded: false, children: [
        { id: 'target', topic: 'Target', children: [] },
      ] },
    ] },
    { id: 'other', topic: 'Other', children: [] },
  ] },
  freeNodes: [{ id: 'sticky', topic: 'Note', nfprogressNote: true, position: { x: 7000, y: 2000 }, children: [] }],
}

beforeEach(async () => {
  vi.resetModules()
  width = 800
  layouts = new Set()
  document.body.innerHTML = '<div id="map"></div><div id="loading"></div>'
  vi.stubGlobal('CSS', { escape: id => id })
  vi.stubGlobal('DOMMatrixReadOnly', Matrix)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { this.callback = callback }
    observe() { layouts.add(this.callback) }
    disconnect() { layouts.delete(this.callback) }
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    if (this.classList.contains('map-container')) return new DOMRect(5, 10, width, 600)
    if (!this.nodeObj) return new DOMRect()
    const canvas = this.closest('.map-canvas')
    if (!canvas?.style.transform) return new DOMRect()
    const { m41, m42, scale } = new Matrix(canvas.style.transform)
    const offset = this.nodeObj.id === 'sticky' ? 7000 : -1500
    return new DOMRect(m41 + offset * scale, m42 + 2000 * scale, 80 * scale, 20 * scale)
  })
  await import('../../../../mindmap_assets/app.js')
  bridge = window.nfprogressMindMap
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete window.nfprogressMindMap
  document.body.replaceChildren()
})

function initialize(readOnly = false, workspace = false) {
  bridge.initialize({
    data: structuredClone(map), locale: 'en', rootTopic: 'Root', readOnly, trackViewport: true,
    detachBranchLabel: 'Detach', attachBranchLabel: 'Attach',
    workspace, centerLabel: 'Center', zoomInLabel: 'Zoom in', zoomOutLabel: 'Zoom out',
  })
  expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'ready' }])
  return bridge.getDataString(false)
}

it.each([false, true])('reveals nested results and distant floating notes without changing the map (read-only %s)', readOnly => {
  const initial = initialize(readOnly)
  expect(document.querySelector('[data-nodeid="metarget"]')).toBeNull()
  for (const id of ['target', 'sticky', 'other']) {
    expect(bridge.focusNode(id)).toBe(true)
    expect(document.querySelector('me-tpc.selected').nodeObj.id).toBe(id)
    expect(bridge.getViewport()).toMatchObject({ nodeId: id, x: 0, y: 0 })
  }
  expect(bridge.getDataString(false)).toBe(initial)
  expect(bridge.focusNode('deleted')).toBe(false)
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
})

it('restores a branch, selection, zoom and pan through layout changes and lets search leave the branch', () => {
  const initial = initialize()
  const view = { x: 25, y: -35, scale: 1.25, nodeId: 'target', branchId: 'branch' }
  bridge.restoreViewport(view)
  width = 500
  for (const measure of layouts) measure()
  expect(bridge.getViewport()).toEqual(view)
  expect(bridge.getDataString(false)).toBe(initial)
  expect(bridge.focusNode('other')).toBe(true)
  expect(bridge.getViewport()).toEqual({ x: 0, y: 0, scale: 1.25, nodeId: 'other', branchId: null })
  expect(bridge.getDataString(false)).toBe(initial)
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
})

it.each([false, true])('reports only the latest user navigation without editing or polling layout (read-only %s)', readOnly => {
  const initial = initialize(readOnly)
  const canvas = document.querySelector('.map-container')
  const measure = vi.spyOn(canvas, 'getBoundingClientRect')
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
  expect(measure).not.toHaveBeenCalled()
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaX: 35, deltaY: 40 }))
  document.querySelector('#zoomin').click()
  const zoomed = bridge.getViewport()
  expect(zoomed.scale).toBeGreaterThan(1)
  expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'viewport', viewport: zoomed }])
  canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 25 }))
  const panned = bridge.getViewport()
  expect(panned.y).toBeCloseTo(zoomed.y + 25 / zoomed.scale)
  // A search before the next poll must not replace the user's navigation.
  bridge.focusNode('target')
  expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'viewport', viewport: panned }])
  bridge.toCenter()
  expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'viewport', viewport: bridge.getViewport() }])
  expect(bridge.getDataString(false)).toBe(initial)
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
})

it('remembers selection and entering and leaving a focused branch', () => {
  initialize(true)
  const branch = document.querySelector('[data-nodeid="mebranch"]')
  branch.setPointerCapture = vi.fn()
  branch.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
  expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'viewport', viewport: expect.objectContaining({ nodeId: 'branch' }) }])
  for (const branchId of ['branch', null]) {
    document.querySelector('#focusBranch').click()
    expect(JSON.parse(bridge.takeEvents())).toEqual([{ type: 'viewport', viewport: expect.objectContaining({ branchId }) }])
  }
})

it('keeps explicit branch changes after revealing a search result', () => {
  initialize()
  bridge.focusNode('target')
  const toggle = () => document.querySelector('[data-nodeid="mebranch"] + me-epd').click()
  toggle()
  expect(document.querySelector('[data-nodeid="metarget"]')).toBeNull()
  toggle()
  bridge.saveNow()
  const branch = JSON.parse(bridge.getDataString(false)).nodeData.children[0]
  expect(branch.expanded).toBe(true)
  expect(branch.children[0].expanded).toBe(false)
})

it('restores a view with no selected node and ignores a removed target', () => {
  const initial = initialize()
  const view = { x: 110, y: -40, scale: 0.75, nodeId: null, branchId: null }
  bridge.restoreViewport(view)
  expect(bridge.getViewport()).toEqual(view)
  expect(bridge.getDataString(false)).toBe(initial)
  initialize(true)
  const defaultView = bridge.getViewport()
  bridge.restoreViewport({ ...view, nodeId: 'missing', branchId: 'branch' })
  expect(bridge.getViewport()).toEqual(defaultView)
})

it('does not let a delayed saved position override navigation or user input', () => {
  initialize()
  document.querySelector('.map-container').dispatchEvent(new WheelEvent('wheel'))
  const initial = bridge.getViewport()
  const late = { x: 10, y: 20, scale: 1.25, nodeId: 'other', branchId: null }
  bridge.restoreViewport(late)
  expect(bridge.getViewport()).toEqual(initial)
  width = 0
  bridge.focusNode('sticky')
  width = 900
  for (const measure of layouts) measure()
  bridge.restoreViewport(late)
  expect(bridge.getViewport()).toMatchObject({ nodeId: 'sticky', x: 0, y: 0 })
  bridge.saveNow()
  const [event] = JSON.parse(bridge.takeEvents())
  expect(event.viewport).toEqual(bridge.getViewport())
  expect(JSON.parse(event.payload)).not.toHaveProperty('viewport')
})

it.each([undefined, { name: 'Old', type: 'dark', cssVar: { '--bgcolor': '#161616' } }])(
  'follows the app theme without changing the map or persisting the display palette (%j)', savedTheme => {
    const data = structuredClone(map)
    if (savedTheme) data.theme = savedTheme
    bridge.initialize({
      data, locale: 'en', rootTopic: 'Root', workspace: true, trackViewport: true,
      detachBranchLabel: 'Detach', attachBranchLabel: 'Attach',
      appearance: { type: 'light', colors: { '--bgcolor': '#f5f5f7', '--panel-bgcolor': '#ffffff' } },
    })
    const canvas = document.querySelector('.map-container')
    expect(canvas.style.getPropertyValue('--bgcolor')).toBe('#f5f5f7')
    expect(canvas.style.getPropertyValue('--main-bgcolor')).toBe('#ffffff')
    bridge.focusNode('target')
    const view = bridge.getViewport()
    const original = bridge.getDataString(false)
    expect(JSON.parse(original).theme).toEqual(savedTheme)
    bridge.takeEvents()
    bridge.setAppearance({ type: 'dark', colors: { '--bgcolor': '#202124', '--panel-bgcolor': '#303238' } })
    expect(canvas.style.getPropertyValue('--bgcolor')).toBe('#202124')
    expect(canvas.style.getPropertyValue('--main-bgcolor')).toBe('#4c4f69')
    expect(document.querySelector('#map').style.getPropertyValue('--panel-bgcolor')).toBe('#303238')
    expect(bridge.getViewport()).toEqual(view)
    expect(bridge.getDataString(false)).toBe(original)
    expect(JSON.parse(bridge.takeEvents())).toEqual([])
  },
)

it('fits a compact workspace until a saved view takes over, without recording automatic zoom', () => {
  const initial = initialize(false, true)
  const canvas = document.querySelector('.map-container')
  Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { value: 700 } })
  Object.defineProperties(document.querySelector('me-nodes'), { offsetWidth: { value: 800 }, offsetHeight: { value: 600 } })
  width = 560
  for (const measure of layouts) measure()
  expect(bridge.getViewport().scale).toBeCloseTo(0.7)
  width = 320
  for (const measure of layouts) measure()
  expect(bridge.getViewport().scale).toBe(0.6)
  const saved = { x: 8, y: 10, scale: 1.25, nodeId: 'target', branchId: null }
  bridge.restoreViewport(saved)
  for (const measure of layouts) measure()
  expect(bridge.getViewport()).toEqual(saved)
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
  expect(bridge.getDataString(false)).toBe(initial)
})

it('creates a topic with Tab that can be saved by the desktop repository', () => {
  initialize(false, true)
  bridge.focusNode('other')
  document.querySelector('.map-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
  const editor = document.querySelector('#input-box')
  editor.innerText = 'New topic'
  editor.dispatchEvent(new FocusEvent('blur'))
  const saved = normalizeMindMapData(JSON.parse(bridge.getDataString()))
  expect(saved.nodeData.children[1].children).toMatchObject([{ topic: 'New topic', children: [] }])
})

it('closes map search with Escape and keeps the embedded preview independent', () => {
  initialize(true, true)
  const controls = document.querySelector('.mind-elixir-toolbar.rb')
  expect(controls.querySelector('#toCenter').getAttribute('aria-label')).toBe('Center')
  expect(controls.querySelector('.nfprogress-floating-control')).toBeNull()
  const search = document.querySelector('.nfprogress-search-panel')
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }))
  expect(search.classList.contains('open')).toBe(true)
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(search.classList.contains('open')).toBe(false)
  expect(document.activeElement).toBe(document.querySelector('.lt .nfprogress-floating-control'))
  initialize(true)
  expect(document.documentElement.classList.contains('map-workspace')).toBe(false)
})

it('edits and extends the selected branch with panel commands and can undo deletion', () => {
  initialize(false, true)
  bridge.focusNode('other')
  expect(bridge.nodeControls()).toMatchObject({ editable: true, branch: true })
  bridge.nodeAction('edit')
  const input = document.querySelector('#input-box')
  // jsdom does not focus a contenteditable selection or calculate innerText.
  input.tabIndex = 0
  input.focus()
  input.innerText = 'Renamed'
  bridge.nodeAction('child')
  expect(bridge.nodeControls().editing).toBe(true)
  const finish = () => {
    const box = document.querySelector('#input-box')
    box.tabIndex = 0
    box.focus()
    bridge.nodeAction('done')
  }
  finish()
  const branch = () => JSON.parse(bridge.getDataString(false)).nodeData.children.find(node => node.id === 'other')
  expect(branch().topic).toBe('Renamed')
  expect(branch().children).toHaveLength(1)
  bridge.nodeAction('sibling')
  finish()
  expect(branch().children).toHaveLength(2)
  bridge.nodeAction('remove')
  expect(branch().children).toHaveLength(1)
  bridge.nodeAction('undo')
  expect(branch().children).toHaveLength(2)
  bridge.nodeAction('redo')
  expect(branch().children).toHaveLength(1)
  const child = branch().children[0]
  bridge.focusNode(child.id)
  bridge.nodeAction('parent')
  finish()
  expect(branch().children[0].children[0].id).toBe(child.id)
  expect(JSON.parse(bridge.takeEvents()).some(event => event.type === 'save')).toBe(true)
})

it('does not mark a freshly opened map dirty when the panel history is empty', () => {
  const initial = initialize(false, true)
  bridge.nodeAction('undo')
  bridge.nodeAction('redo')
  expect(JSON.parse(bridge.takeEvents())).toEqual([])
  expect(bridge.getDataString(false)).toBe(initial)
})

it('persists undo and redo from the floating panel while viewing a single branch', () => {
  initialize(false, true)
  bridge.focusNode('other')
  document.querySelector('#focusBranch').click()
  bridge.focusNode('other')
  expect(bridge.getViewport().branchId).toBe('other')
  bridge.nodeAction('edit')
  const box = document.querySelector('#input-box')
  box.tabIndex = 0
  box.focus()
  box.innerText = 'Renamed'
  bridge.nodeAction('done')
  const topic = () => JSON.parse(bridge.getDataString(false)).nodeData.children[1].topic
  expect(topic()).toBe('Renamed')
  expect(document.activeElement).toBe(document.querySelector('.map-container'))
  bridge.takeEvents()
  bridge.nodeAction('undo')
  expect(topic()).toBe('Other')
  expect(JSON.parse(bridge.takeEvents())).toContainEqual({ type: 'changed' })
  expect(bridge.getViewport().branchId).toBe('other')
  bridge.nodeAction('redo')
  expect(topic()).toBe('Renamed')
  expect(JSON.parse(bridge.takeEvents())).toContainEqual({ type: 'changed' })
  expect(bridge.getViewport().branchId).toBe('other')
  expect(document.activeElement).toBe(document.querySelector('.map-container'))
})

it('protects the root, read-only maps and locked branches from panel mutations', () => {
  const initial = initialize(true)
  bridge.focusNode('other')
  for (const action of ['child', 'edit', 'sibling', 'remove']) bridge.nodeAction(action)
  expect(bridge.getDataString()).toBe(initial)
  const data = structuredClone(map)
  data.nodeData.children[1].nfprogressReadOnly = true
  bridge.initialize({ data, locale: 'ru', trackViewport: true, detachBranchLabel: 'Detach', attachBranchLabel: 'Attach' })
  const before = bridge.getDataString()
  bridge.focusNode('root')
  expect(bridge.nodeControls().branch).toBe(false)
  for (const action of ['parent', 'sibling', 'remove']) bridge.nodeAction(action)
  bridge.focusNode('other')
  expect(bridge.nodeControls().editable).toBe(false)
  for (const action of ['child', 'edit', 'remove']) bridge.nodeAction(action)
  expect(bridge.getDataString()).toBe(before)
})
