import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { ref } from 'vue'
import { expect, it, vi } from 'vitest'
import ProjectSyncControl from './ProjectSyncControl.vue'
import CloudProjectList from './CloudProjectList.vue'
import { webProjectSyncKey } from './projectSync'

it('shares confirmed web selection with the edit switch, including at the quota limit', async () => {
  const active = ref<boolean>()
  const setEnabled = vi.fn(async (_id: string, value: boolean) => { active.value = value })
    .mockRejectedValueOnce(new Error('offline'))
  const global = {
    plugins: [createPinia()],
    provide: { [webProjectSyncKey]: { enabled: () => active.value, busy: () => false, setEnabled } },
    stubs: { teleport: true, IonIcon: true },
  }
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  const project = { projectId: 'one', name: 'Роман', status: 'ready', origin: 'remote' as const }
  const list = mount(CloudProjectList, { global, props: {
    projects: [project], capacity: { used: 2, limit: 1 }, emptyMessage: '',
  } })
  const edit = mount(ProjectSyncControl, { global, props: { projectId: project.projectId, name: project.name } })
  await list.get('[data-testid=choose-sync-projects]').trigger('click')
  expect(list.get('[data-testid=sync-capacity]').text()).toContain('0 из 1')
  const box = () => list.get<HTMLInputElement>('input')
  const toggle = () => edit.get<HTMLInputElement>('[role=switch]')
  expect(box().element.disabled).toBe(true)
  active.value = true
  await flushPromises()
  await box().trigger('click')
  await flushPromises()
  expect(setEnabled).toHaveBeenCalledWith('one', false)
  expect(list.find('[role=alert]').exists()).toBe(true)
  expect(toggle().element.checked).toBe(true)
  await box().trigger('click')
  await flushPromises()
  expect(toggle().element.checked).toBe(false)
  expect(box().element.checked).toBe(false)
  await toggle().trigger('click')
  await flushPromises()
  expect(box().element.checked).toBe(true)
  expect(toggle().element.checked).toBe(true)
  list.unmount()
  edit.unmount()
})
