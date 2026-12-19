import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { useUpdaterStore } from '@/stores/updater'

import UpdatePrompt from './UpdatePrompt.vue'

function prompt(notes = 'Исправления и улучшения') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const updater = useUpdaterStore(pinia)
  updater.status = 'available'
  updater.availableVersion = '4.15.0'
  updater.releaseNotes = notes

  const host = document.body.appendChild(document.createElement('div'))
  const wrapper = mount(UpdatePrompt, {
    attachTo: host,
    global: {
      plugins: [pinia],
      stubs: { IonIcon: true, IonSpinner: true },
    },
  })
  onTestFinished(() => {
    wrapper.unmount()
    host.remove()
    vi.restoreAllMocks()
  })
  return { wrapper, updater }
}

describe('UpdatePrompt', () => {
  it('announces an available version and can be postponed', async () => {
    const { wrapper } = prompt()
    expect(wrapper.get('[role="dialog"]').attributes('aria-labelledby')).toBe('update-prompt-title')
    expect(wrapper.text()).toContain('4.15.0')
    expect(wrapper.text()).toContain('Исправления и улучшения')

    await wrapper.get('.update-prompt__close').trigger('click')
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  })

  it('centers a bounded prompt and keeps the heading and actions outside the scrolling release notes', async () => {
    const { wrapper, updater } = prompt()
    const dialog = wrapper.get('[role="dialog"]')
    const panel = getComputedStyle(dialog.element)
    expect(panel.position).toBe('fixed')
    expect(panel.left).toBe('50vw')
    expect(panel.top).toBe('50dvh')
    expect(panel.transform).toBe('translate(-50%, -50%)')
    expect(panel.height).toBe('29rem')
    expect(panel.overflowY).toBe('auto')

    updater.releaseNotes = 'Заголовок\n\n\t' + 'a'.repeat(500) + '\nСтрока'.repeat(80) + '\n<test>Конец</test>'
    await nextTick()
    const notes = dialog.get('.update-prompt__notes')
    expect(notes.element.textContent).toBe(updater.releaseNotes)
    expect(notes.find('test').exists()).toBe(false)
    expect(notes.element.parentElement).toBe(dialog.element)
    expect(dialog.get('#update-prompt-title').element.closest('.update-prompt__notes')).toBeNull()
    expect(dialog.get('.update-prompt__actions').element.parentElement).toBe(dialog.element)
    expect(getComputedStyle(dialog.element).height).toBe(panel.height)
    const style = getComputedStyle(notes.element)
    expect(style.overflowY).toBe('auto')
    expect(style.whiteSpace).toBe('pre-wrap')
    expect(style.overflowWrap).toBe('anywhere')
  })

  it('allows keyboard scrolling and postponing without triggering application shortcuts', async () => {
    const { wrapper } = prompt()
    const notes = wrapper.get<HTMLElement>('.update-prompt__notes')
    expect(notes.attributes('tabindex')).toBe('0')
    expect(notes.attributes('role')).toBe('region')
    expect(notes.attributes('aria-label')).toBeTruthy()
    notes.element.focus()
    expect(document.activeElement).toBe(notes.element)
    const shortcut = vi.fn()
    window.addEventListener('keydown', shortcut)
    try {
      const page = new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
      notes.element.dispatchEvent(page)
      expect(page.defaultPrevented).toBe(false)
      await notes.trigger('keydown', { key: 'Escape' })
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
      expect(shortcut).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', shortcut)
    }
  })

  it('preserves install and progress controls without adding an empty scrolling region', async () => {
    const { wrapper, updater } = prompt('')
    const install = vi.spyOn(updater, 'installUpdate').mockResolvedValue(undefined)
    expect(wrapper.find('.update-prompt__notes').exists()).toBe(false)
    await wrapper.get('.update-prompt__actions button:last-child').trigger('click')
    expect(install).toHaveBeenCalledOnce()
    updater.status = 'downloading'
    updater.totalBytes = 100
    updater.downloadedBytes = 42
    await nextTick()
    expect(wrapper.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('42')
    expect(wrapper.find('button').exists()).toBe(false)
    await wrapper.get('[role="dialog"]').trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true)
  })
})
