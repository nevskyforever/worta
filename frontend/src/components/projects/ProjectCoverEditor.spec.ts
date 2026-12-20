import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { bundledLocale } from '@/content/bundledContent'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import { projectFixture } from '@/test/fixtures'
import ProjectCoverEditor from './ProjectCoverEditor.vue'
import ProjectCreateDialog from './ProjectCreateDialog.vue'
import ProjectEditDialog from './ProjectEditDialog.vue'
import { coverPresets } from './projectCoverPresets'
import { projectCoverDataUrlToBytes } from './projectCoverPreparation'

const preset = '.cover-editor__preset'
const thumbnail = '.cover-editor__thumbnail'
const previous = 'data:image/jpeg;base64,/9j/2Q=='
const globalOptions = (pinia = createPinia()) => ({
  plugins: [pinia],
  stubs: { IonModal: { template: '<div><slot /></div>' }, IonHeader: true, IonIcon: true,
    IonContent: { template: '<main><slot /></main>' }, IonFooter: { template: '<footer><slot /></footer>' },
    IonToolbar: { template: '<div><slot /></div>' }, IonSpinner: true, ProjectSyncControl: true },
})

function encoding() {
  const commands = { setTransform: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), closePath: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillStyle: '' }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(commands as unknown as CanvasRenderingContext2D)
  const callbacks: BlobCallback[] = []
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, done, mime) {
    expect([this.width, this.height, mime]).toEqual([1000, 1500, 'image/jpeg'])
    callbacks.push(done)
  })
  const finish = (index = 0) => {
    callbacks[index]!(new Blob([Uint8Array.of(255, 216, index, 255, 217)], { type: 'image/jpeg' }))
  }
  return { commands, finish }
}

afterEach(() => vi.restoreAllMocks())

describe('built-in project covers', () => {
  it('offers eight localized, keyboard-accessible choices alongside the local file picker', async () => {
    const pinia = createPinia()
    const locale = useLocaleStore(pinia)
    const wrapper = mount(ProjectCoverEditor, { global: globalOptions(pinia) })
    expect(new Set(coverPresets.map(p => p.color)).size).toBe(8)
    expect(wrapper.get('input[type=file]').attributes('accept')).toBe('image/jpeg,image/png,image/webp')
    for (const { code } of SUPPORTED_LANGUAGES) {
      locale.language = code
      locale.messages = await bundledLocale(code)
      await nextTick()
      const options = wrapper.findAll('button' + preset)
      const names = options.map(button => button.attributes('aria-label'))
      expect(new Set(names).size).toBe(8)
      expect(options.every(button => button.attributes('type') === 'button'
        && button.attributes('aria-pressed') === 'false' && button.attributes('aria-label') === button.attributes('title'))).toBe(true)
      if (code !== 'ru') expect([wrapper.get('[role=group]').text(), ...names].join()).not.toMatch(/[а-яё]/i)
    }
    await wrapper.setProps({ disabled: true })
    expect(wrapper.findAll(preset).every(button => button.attributes('disabled') !== undefined)).toBe(true)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    wrapper.unmount()
  })

  it('draws the original mountains and sun and keeps only the last choice despite out-of-order encoding', async () => {
    const wrapper = mount(ProjectCoverEditor, { global: globalOptions() })
    const { commands, finish } = encoding()
    const buttons = wrapper.findAll(preset)
    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')
    expect(commands.moveTo).toHaveBeenCalledWith(0, 400)
    expect(commands.lineTo).toHaveBeenCalledWith(112, 200)
    expect(commands.arc).toHaveBeenCalledWith(102, 113, 52, 0, 2 * Math.PI)
    finish(1)
    finish(0)
    await vi.waitFor(() => expect(wrapper.emitted('update:modelValue')).toHaveLength(1))
    const value = wrapper.emitted('update:modelValue')![0]![0] as string
    expect(await projectCoverDataUrlToBytes(value)).toEqual(Uint8Array.of(255, 216, 1, 255, 217))
    await wrapper.setProps({ modelValue: value })
    expect(buttons[1]!.attributes('aria-pressed')).toBe('true')
    expect(wrapper.get(thumbnail).attributes('src')).toBe(value)
    await buttons[2]!.trigger('click')
    await wrapper.get('.cover-editor__remove').trigger('click')
    finish(2)
    expect(wrapper.emitted('update:modelValue')).toEqual([[value], [null]])
    wrapper.unmount()
  })

  it('keeps the previous image if canvas preparation fails', async () => {
    const wrapper = mount(ProjectCoverEditor, { props: { modelValue: previous }, global: globalOptions() })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    await wrapper.get(preset).trigger('click')
    await nextTick()
    expect(wrapper.get('[role=alert]').text()).toBeTruthy()
    expect(wrapper.get(thumbnail).attributes('src')).toBe(previous)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.emitted('preparing')).toEqual([[true], [false]])
    wrapper.unmount()
  })

  it.each([false, true])('blocks early creation and submits a normal JPEG (cloud %s)', async cloudPlan => {
    const wrapper = mount(ProjectCreateDialog, { props: { open: true, cloudPlan }, global: globalOptions() })
    const { finish } = encoding()
    await wrapper.get('#project-name').setValue('Draft')
    await wrapper.get(preset).trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()
    expect(wrapper.get('button[type=submit]').attributes('disabled')).toBeDefined()
    finish()
    await vi.waitFor(() => expect(wrapper.find(thumbnail).exists()).toBe(true))
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')?.[0]?.[0]).toMatchObject({ cover_image: wrapper.get(thumbnail).attributes('src') })
    wrapper.unmount()
  })

  it.each([false, true])('preserves the original cover on cancel and respects a later edit (cloud %s)', async cloudPlan => {
    const project = projectFixture({ cover_image: previous, personal_goal: 0, deadline: null })
    const wrapper = mount(ProjectEditDialog, { props: { open: true, project, cloudPlan }, global: globalOptions() })
    const { finish } = encoding()
    await wrapper.get(preset).trigger('click')
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')).toBeUndefined()
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    finish(0)
    expect(wrapper.get(thumbnail).attributes('src')).toBe(previous)
    await wrapper.findAll(preset)[7]!.trigger('click')
    finish(1)
    await vi.waitFor(() => expect(wrapper.get(thumbnail).attributes('src')).not.toBe(previous))
    const value = wrapper.get(thumbnail).attributes('src')
    await wrapper.setProps({ project: { ...project, cover_image: 'another.jpg' } })
    expect(wrapper.get(thumbnail).attributes('src')).toBe(value)
    await wrapper.get('form').trigger('submit')
    expect(wrapper.emitted('submit')?.[0]?.[0]).toMatchObject({ cover_image: value })
    wrapper.unmount()
  })
})
