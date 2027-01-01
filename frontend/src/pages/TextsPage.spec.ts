import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { documentsApi } from '@/api/documents'
import { projectsApi } from '@/api/projects'
import { announceDataChange } from '@/services/dataChanges'
import { projectFixture } from '@/test/fixtures'
import type { ProjectDocument } from '@/types/documents'

import TextsPage from './TextsPage.vue'

vi.mock('@/api/documents', () => ({
  documentsApi: { list: vi.fn() },
}))
vi.mock('@/api/projects', () => ({
  projectsApi: { list: vi.fn() },
}))

const ionicStubs = {
  IonContent: { template: '<div><slot /></div>' },
  IonIcon: true,
  IonPage: { template: '<div><slot /></div>' },
  RouterLink: {
    props: ['to'],
    template: '<a :data-route-name="to.name" :data-stage-id="to.params.stageId"><slot /></a>',
  },
}

function documentFixture(
  stageId: string | null,
  symbols = 12,
  updatedAt = '2026-08-31T10:00:00Z',
): ProjectDocument {
  return {
    project_id: 'project-id',
    stage_id: stageId,
    content: { type: 'doc' },
    exists: true,
    updated_at: updatedAt,
    docx_path: null,
    sync_state: 'unlinked',
    last_synced_hash: null,
    last_synced_at: null,
    local_dirty: true,
    word_dirty: false,
    symbols,
    has_content: true,
  }
}

function mountPage() {
  return mount(TextsPage, {
    global: { plugins: [createPinia()], stubs: ionicStubs },
  })
}

describe('TextsPage', () => {
  beforeEach(() => {
    vi.mocked(documentsApi.list).mockReset()
    vi.mocked(projectsApi.list).mockReset()
    vi.mocked(documentsApi.list).mockResolvedValue([
      documentFixture(null),
      documentFixture('stage-id', 24),
    ])
    vi.mocked(projectsApi.list).mockResolvedValue([
      projectFixture({
        id: 'project-id',
        name: 'Роман',
        work_method: 'app',
        stages: [projectFixture({
          id: 'stage-id',
          name: 'Глава 1',
          parent_project_id: 'project-id',
          work_method: 'app',
        })],
        stages_enabled: true,
      }),
    ])
  })

  it('displays project and stage documents with their names', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.text()).toContain('Роман')
    expect(wrapper.text()).toContain('текст проекта')
    expect(wrapper.text()).toContain('Роман: Глава 1')
    expect(wrapper.findAll('a')).toHaveLength(2)
    expect(wrapper.findAll('a')[0]?.attributes('data-route-name')).toBe('document')
    expect(wrapper.findAll('a')[1]?.attributes('data-route-name')).toBe('stage-document')
    expect(wrapper.findAll('a')[1]?.attributes('data-stage-id')).toBe('stage-id')
    wrapper.unmount()
  })

  it('filters project and stage documents by their names', async () => {
    const wrapper = mountPage()
    await flushPromises()
    const search = wrapper.get('input[type="search"]')
    expect(search.attributes('placeholder')).toBe('Поиск по проектам и этапам')

    await search.setValue('роман')

    expect(wrapper.findAll('a')).toHaveLength(2)

    await search.setValue('глава')

    expect(wrapper.findAll('a')).toHaveLength(1)
    expect(wrapper.text()).toContain('Роман: Глава 1')
    expect(wrapper.text()).not.toContain('текст проекта')

    await search.setValue('не существует')

    expect(wrapper.findAll('a')).toHaveLength(0)
    expect(wrapper.text()).toContain('Ничего не найдено')

    await wrapper.get('button[aria-label="Очистить поиск"]').trigger('click')
    expect(wrapper.findAll('a')).toHaveLength(2)
    wrapper.unmount()
  })

  it('reloads documents after project data changes', async () => {
    const wrapper = mountPage()
    await flushPromises()
    vi.mocked(documentsApi.list).mockResolvedValue([documentFixture('stage-id', 30)])

    announceDataChange('projects')
    await flushPromises()

    expect(documentsApi.list).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Роман: Глава 1')
    expect(wrapper.text()).not.toContain('текст проекта')
    wrapper.unmount()
  })

  it('places the most recently changed text first', async () => {
    vi.mocked(documentsApi.list).mockResolvedValue([
      documentFixture(null, 12, '2026-08-31T09:00:00Z'),
      documentFixture('stage-id', 24, '2026-08-31T11:00:00Z'),
    ])
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.findAll('a')[0]?.text()).toContain('Роман: Глава 1')
    wrapper.unmount()
  })

  it('hides documents whose project or stage uses another work method', async () => {
    vi.mocked(documentsApi.list).mockResolvedValue([
      documentFixture(null),
      documentFixture('stage-id', 24),
      documentFixture('manual-stage', 36),
    ])
    vi.mocked(projectsApi.list).mockResolvedValue([
      projectFixture({
        id: 'project-id',
        name: 'Роман',
        work_method: 'manual',
        stages: [
          projectFixture({ id: 'stage-id', name: 'Глава 1', work_method: 'app' }),
          projectFixture({ id: 'manual-stage', name: 'Ручной этап', work_method: 'manual' }),
        ],
      }),
    ])

    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.findAll('a')).toHaveLength(1)
    expect(wrapper.text()).toContain('Роман: Глава 1')
    expect(wrapper.text()).not.toContain('текст проекта')
    expect(wrapper.text()).not.toContain('Ручной этап')
    wrapper.unmount()
  })
})
