import { todayIsoDate } from '@/utils/projectPlanning'
import { ApiError } from '@/api/client'
import { manuscriptNamesKey } from '@/components/game/room/library'
import { defineComponent, h, inject } from 'vue'
import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import { storageCopy } from '@/content/cloudStorage'
import { CryptoError } from '@/crypto'
import { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import { BrowserCloudReadError } from '@/platform/web/cloudRead'
import { createGameProfile } from '@/platform/web/onlineGame'
import WorkspaceSummaries from '@/components/projects/WorkspaceSummaries.vue'

const fixture = vi.hoisted(() => ({
  status: 'logged_out' as 'logged_out' | 'legal_required' | 'authenticated' | 'unlocked' | 'locked',
  username: null as string | null,
  requireLegal: false,
  revision: '1',
  cloudResponse: { cloud_project_ids: ['server-project-1'], cloud_project_count: 1, max_cloud_projects: 8 },
  cloudFailure: false,
  createCloudProject: vi.fn(), login: vi.fn(), acceptLegal: vi.fn(), unlock: vi.fn(), lock: vi.fn(), logout: vi.fn(), dispose: vi.fn(),
}))

vi.mock('@/platform/web/cloudAccountSession', () => ({
  BrowserCloudAccountSession: class {
    get status() { return fixture.status }
    get username() { return fixture.username }
    get legalDocuments() { return fixture.status === 'legal_required' ? [{
      document_id: 'wotra.beta_terms', document_type: 'beta_terms', revision: fixture.revision,
      content_checksum: 'a'.repeat(64), language: 'ru', title: 'Закрытое тестирование worta',
      content: 'Возможны ошибки и потеря данных.', mandatory: true,
      requires_explicit_acceptance: true, accepted: false,
    }] : [] }
    async createCloudProject(name: string, signal: AbortSignal) { return fixture.createCloudProject(name, signal) }
    async listCloudProjects() {
      if (fixture.cloudFailure) throw Error('network_failure')
      return structuredClone(fixture.cloudResponse)
    }
    async login(username: string, password: string) {
      fixture.login(username, password)
      fixture.username = username
      fixture.status = fixture.requireLegal ? 'legal_required' : 'authenticated'
    }
    async acceptLegalDocuments(language: string, documents: unknown[]) {
      fixture.acceptLegal(language, documents)
      fixture.status = 'authenticated'
    }
    async unlock(password: string) {
      fixture.unlock(password)
      if (password === 'wrong') throw new CryptoError('decrypt_failed')
      fixture.status = 'unlocked'
    }
    async lock() { fixture.lock(); fixture.status = 'locked' }
    async logout() { fixture.logout(); fixture.status = 'logged_out'; fixture.username = null }
    async dispose() { fixture.dispose() }
  },
}))

import BrowserCloudAccountCard from './BrowserCloudAccountCard.vue'

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  fixture.status = 'logged_out'
  fixture.revision = '1'
  fixture.username = null
  fixture.requireLegal = false
  fixture.cloudResponse = { cloud_project_ids: ['server-project-1'], cloud_project_count: 1, max_cloud_projects: 8 }
  fixture.cloudFailure = false
  fixture.createCloudProject.mockReset()
  for (const name of ['login', 'acceptLegal', 'unlock', 'lock', 'logout', 'dispose'] as const) fixture[name].mockClear()
})

it('checks legal status at login and gates the encrypted account until explicit acceptance', async () => {
  fixture.requireLegal = true
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(BrowserCloudAccountCard, { global: { plugins: [pinia], stubs: { teleport: true } } })
  expect(wrapper.find('a[href*="/legal/"]').exists()).toBe(false)
  await wrapper.get('input[autocomplete="username"]').setValue('one')
  await wrapper.get('input[autocomplete="current-password"]').setValue('account-pass')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('legal_required')
  expect(wrapper.text()).toContain('Закрытое тестирование worta')
  expect(wrapper.text()).toContain('потеря данных')
  const accept = wrapper.get('dialog[open] button[type=submit]')
  expect(accept.text()).toBe('Подтвердить выбор')
  expect(accept.attributes('disabled')).toBeDefined()
  await wrapper.get('dialog form').trigger('submit')
  expect(fixture.acceptLegal).not.toHaveBeenCalled()
  await wrapper.get('input[type="checkbox"]').setValue(true)
  expect(wrapper.get<HTMLButtonElement>('dialog button[type=submit]').element.disabled).toBe(false)
  await wrapper.get('dialog form').trigger('submit')
  await flushPromises()
  expect(fixture.acceptLegal).toHaveBeenCalledOnce()
  expect(wrapper.find('dialog').exists()).toBe(false)
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('authenticated')
  wrapper.unmount()
})

it('re-opens the same account review and requires new checks after Web refreshes stale documents', async () => {
  fixture.status = 'legal_required'
  fixture.acceptLegal.mockImplementationOnce(() => {
    fixture.revision = '2'
    throw new ApiError(409, 'legal_document_version_changed', 'private detail')
  })
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session: new BrowserCloudAccountSession() },
    global: { plugins: [pinia], stubs: { teleport: true } },
  })
  await wrapper.get('dialog .nf-button--secondary').trigger('click')
  expect(wrapper.find('dialog').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('потеря данных')
  expect(fixture.acceptLegal).not.toHaveBeenCalled()
  expect(fixture.logout).not.toHaveBeenCalled()
  await wrapper.get('button[aria-haspopup=dialog]').trigger('click')
  expect(wrapper.findAll('dialog[open]')).toHaveLength(1)
  await wrapper.get('dialog input[type=checkbox]').setValue(true)
  await wrapper.get('dialog form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('dialog [role=alert]').text()).not.toContain('private detail')
  expect(wrapper.get('dialog .legal-document__meta').text()).toContain('2')
  expect(wrapper.get<HTMLInputElement>('dialog input[type=checkbox]').element.checked).toBe(false)
  await wrapper.get('dialog form').trigger('submit')
  expect(fixture.acceptLegal).toHaveBeenCalledOnce()
  await wrapper.get('dialog input[type=checkbox]').setValue(true)
  await wrapper.get('dialog form').trigger('submit')
  await flushPromises()
  expect(fixture.acceptLegal).toHaveBeenLastCalledWith('ru', [{
    document_id: 'wotra.beta_terms', language: 'ru', revision: '2', content_checksum: 'a'.repeat(64),
  }])
  expect(wrapper.find('dialog').exists()).toBe(false)
  wrapper.unmount()
})

it('renders markup in a username only as literal text', async () => {
  const wrapper = mount(BrowserCloudAccountCard, { global: { plugins: [createPinia()] } })
  const username = '<em>Reader</em>'
  await wrapper.get('input[autocomplete="username"]').setValue(username)
  await wrapper.get('input[autocomplete="current-password"]').setValue('account-pass')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.text()).toContain(username)
  expect(wrapper.find('strong em').exists()).toBe(false)
  wrapper.unmount()
})

it('shows the bounded Web account, unlock, lock and logout flow without Note actions', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(BrowserCloudAccountCard, { global: { plugins: [pinia] } })
  expect(wrapper.text()).toContain('Облачные проекты worta')
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('logged_out')
  await wrapper.get('input[autocomplete="username"]').setValue('one')
  await wrapper.get('input[autocomplete="current-password"]').setValue('account-pass')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(fixture.login).toHaveBeenCalledWith('one', 'account-pass')
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('authenticated')
  await wrapper.get('button').trigger('click')
  await flushPromises()
  expect(wrapper.get('[data-testid="server-cloud-project-catalog"]').text()).toContain('server-project-1')
  expect(wrapper.text()).toContain('Проектов на сервере: 1 из 8')
  expect(wrapper.text()).toContain('Сервер вернул только идентификаторы')
  expect(wrapper.text()).not.toContain('PRIVATE_LOCAL_PROJECT')
  fixture.cloudFailure = true
  await wrapper.findAll('[data-testid="server-cloud-project-catalog"] button')[0]!.trigger('click')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Не удалось получить список с сервера')
  fixture.cloudFailure = false
  fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
  await wrapper.findAll('[data-testid="server-cloud-project-catalog"] button')[0]!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('На сервере пока нет облачных проектов')
  await wrapper.get('input[autocomplete="off"]').setValue('wrong')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('Проверьте пароль шифрования')
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('authenticated')
  await wrapper.get('input[autocomplete="off"]').setValue('correct')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('unlocked')
  expect(wrapper.text()).toContain('Ключ шифрования разблокирован')
  expect(wrapper.find('button[data-note-action]').exists()).toBe(false)
  await wrapper.findAll('button').find(button => button.text().includes('Заблокировать ключ'))!.trigger('click')
  await flushPromises()
  expect(fixture.lock).toHaveBeenCalledOnce()
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('locked')
  await wrapper.findAll('button').find(button => button.text().includes('Выйти из аккаунта'))!.trigger('click')
  await flushPromises()
  expect(fixture.logout).toHaveBeenCalledOnce()
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('logged_out')
  wrapper.unmount()
  expect(fixture.dispose).toHaveBeenCalledOnce()
})

it('offers keyboard submission only when unlocked, preserves a failed name, and refreshes the catalog after retry', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  fixture.status = 'authenticated'
  fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
  const wrapper = mount(BrowserCloudAccountCard, { global: { plugins: [pinia] } })
  expect(wrapper.find('[data-testid="cloud-project-create"]').exists()).toBe(false)
  await wrapper.get('input[autocomplete="off"]').setValue('correct')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  const form = wrapper.get('[data-testid="cloud-project-create"]')
  expect(form.get('button').attributes('disabled')).toBeDefined()
  await form.get('input').setValue('  Первый проект  ')
  let fail!: (error: Error) => void
  fixture.createCloudProject.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  await form.trigger('submit')
  expect(form.get('[role="status"]').text()).toContain('Сохраняем')
  expect(form.get('button').attributes('disabled')).toBeDefined()
  await form.trigger('submit')
  expect(fixture.createCloudProject).toHaveBeenCalledExactlyOnceWith('Первый проект', expect.any(AbortSignal))
  fail(new Error('network failure'))
  await flushPromises()
  expect(form.get('[role="alert"]').text()).toContain('с тем же названием')
  expect(form.get('input').element.value).toBe('  Первый проект  ')
  fixture.createCloudProject.mockRejectedValueOnce(new ApiError(409, 'cloud_storage_quota_exceeded', ''))
  await form.trigger('submit')
  await flushPromises()
  expect(form.get('[role="alert"]').text()).toContain('не хватает места в облаке')
  expect(form.get('input').element.value).toBe('  Первый проект  ')
  fixture.createCloudProject.mockImplementationOnce(async () => {
    fixture.cloudResponse = { cloud_project_ids: ['new-cloud-project'], cloud_project_count: 1, max_cloud_projects: 8 }
    return { projectId: 'new-cloud-project', serverSequence: 1 }
  })
  await form.trigger('submit')
  await flushPromises()
  expect(form.get('input').element.value).toBe('')
  expect(form.get('[role="status"]').text()).toContain('Облачный проект создан')
  expect(wrapper.get('[data-testid="server-cloud-project-catalog"]').text()).toContain('new-cloud-project')
  await wrapper.get('[data-testid="cloud-account-lock"]').trigger('click')
  await flushPromises()
  expect(wrapper.find('[data-testid="cloud-project-create"]').exists()).toBe(false)
  wrapper.unmount()
})

it('opens the saved project once and replaces the generic storage error when only its cover was rejected', async () => {
  const { BrowserCloudAccountSession } = await import('@/platform/web/cloudAccountSession')
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const notices = useNotificationsStore(pinia)
  fixture.status = 'unlocked'
  fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3,
    projectPauses: async () => [],
    readCloudProject: async (projectId: string) => ({
      projectId, cursor: 1, metadata: { name: 'Роман', status: 'активен', unit: 'symbols', goal: 100 },
    }),
  })
  fixture.createCloudProject.mockImplementationOnce(async () => {
    notices.error(storageCopy('ru').rejected)
    fixture.cloudResponse = { cloud_project_ids: ['saved'], cloud_project_count: 1, max_cloud_projects: 8 }
    return { projectId: 'saved', serverSequence: 1, coverRejected: 'cloud_storage_quota_exceeded' }
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' },
    global: { plugins: [pinia], stubs: { ProjectCreateDialog: true, BrowserCloudProjectRead: true, RouterLink: true } },
  })
  try {
    await flushPromises()
    await wrapper.vm.newProject()
    const dialog = wrapper.getComponent({ name: 'ProjectCreateDialog' })
    dialog.vm.$emit('submit', { name: 'Роман', cover_image: 'data:image/jpeg;base64,/9j/2Q==' })
    await flushPromises()
    expect(fixture.createCloudProject).toHaveBeenCalledOnce()
    expect(wrapper.findComponent({ name: 'ProjectCreateDialog' }).exists()).toBe(false)
    expect(wrapper.getComponent({ name: 'BrowserCloudProjectRead' }).props('projectId')).toBe('saved')
    expect(notices.notifications).toMatchObject([{ kind: 'warning', message: storageCopy('ru').coverRejected }])
  } finally { wrapper.unmount(); notices.clear() }
})

it('provides verified covers on direct game entry and drops an outdated cover when the reference changes', async () => {
  const { BrowserCloudAccountSession } = await import('@/platform/web/cloudAccountSession')
  fixture.status = 'unlocked'
  const cover = 'data:image/jpeg;base64,/9j/2Q=='
  const read = {
    projectId: 'server-project-1',
    metadata: { name: 'Проект', cover_reference: { blob_id: 'a' } },
    structure: { stages: [{ header: { entity_id: 's' }, stage: { name: 'Глава' } }] },
  }
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3,
    projectPauses: async () => [],
    readCloudProject: async () => read,
    readProjectCover: vi.fn().mockResolvedValue(cover),
  })
  const reader = defineComponent({
    emits: ['updated'],
    setup() {
      const catalog = inject(manuscriptNamesKey)!
      return () => {
        const stage = catalog.value.get('stage:server-project-1:s')
        return h('span', stage?.coverUrl === cover ? stage.title : 'fallback')
      }
    },
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'game' },
    global: { plugins: [createPinia()], stubs: { BrowserCloudProjectRead: reader } },
  })
  try {
    await flushPromises()
    const header = wrapper.get('.game-workspace > .page-header')
    expect(header.get('h1').attributes('id')).toBe(wrapper.attributes('aria-labelledby'))
    expect(header.text()).toBe('Игровой режим')
    const game = wrapper.getComponent(reader)
    expect(game.text()).toBe('Проект — Глава')
    game.vm.$emit('updated', { ...read, metadata: { ...read.metadata, cover_reference: { blob_id: 'b' } } })
    await flushPromises()
    expect(game.text()).toBe('fallback')
    expect(session.readProjectCover).toHaveBeenCalledExactlyOnceWith(read.projectId, read.metadata.cover_reference, expect.any(AbortSignal))
  } finally { wrapper.unmount() }
})

it('can retry a failed Web catalog read from search without resetting the workspace', async () => {
  const { BrowserCloudAccountSession } = await import('@/platform/web/cloudAccountSession')
  fixture.status = 'unlocked'
  fixture.cloudFailure = true
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3,
    projectPauses: async () => [],
    readCloudProject: async (projectId: string) => ({
      projectId, cursor: 1, kind: 'metadata_only', metadata: { name: 'Проект' },
    }),
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'texts' },
    global: { plugins: [createPinia()], stubs: { RouterLink: true } },
  })
  try {
    await flushPromises()
    const signal = new AbortController().signal
    await expect(wrapper.vm.loadSearch(signal)).rejects.toThrow('unavailable')
    fixture.cloudFailure = false
    const previous = new AbortController()
    const retry = wrapper.vm.loadSearch(previous.signal, true)
    // The parent cancels the previous search when the catalog starts loading.
    expect(wrapper.vm.selectionLoading).toBe(true)
    previous.abort()
    await expect(retry).rejects.toMatchObject({ name: 'AbortError' })
    await flushPromises()
    await expect(wrapper.vm.loadSearch(signal)).resolves.toMatchObject({ entries: [{ kind: 'project', title: 'Проект' }] })
  } finally { wrapper.unmount() }
})

it('searches newly confirmed native materials in the open reader and clears access on catalog replacement and lock', async () => {
  const { BrowserCloudAccountSession } = await import('@/platform/web/cloudAccountSession')
  fixture.status = 'unlocked'
  const id = 'server-project-1'
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3,
    projectPauses: async () => [],
    onRevoked: () => () => {},
    readEmptyCatalog: async () => ({
      projectId: null, catalog: { heads: new Map(), projects: {} }, cursor: 0, catalogEpoch: 1, linearAccount: true,
    }),
    readCloudProject: vi.fn().mockResolvedValue({
      projectId: id, cursor: 1, kind: 'metadata_only', metadata: { name: 'Книга', work_method: 'app' },
    }),
    readRecoveryProject: vi.fn().mockResolvedValue({
      cursor: 2, project: { id, name: 'Книга', payload: { work_method: 'app' }, unit: 'symbols', status: 'активен' },
      stages: [], maps: [], notes: [], progress: [], games: [],
      documents: [{ id: 'draft', project_id: id, stage_id: null, title: 'Глава',
        content_json: { type: 'doc', content: [{ type: 'text', text: 'Рассвет' }] } }],
    }),
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'texts' },
    global: { plugins: [createPinia()], stubs: { RouterLink: true } },
  })
  try {
    await flushPromises()
    const search = () => wrapper.vm.loadSearch(new AbortController().signal)
    await expect(search()).resolves.toMatchObject({ entries: [{ kind: 'project', title: 'Книга' }] })
    await wrapper.vm.restoreSection({ id, stage: undefined, document: undefined }, false)
    await flushPromises()
    await expect(search()).resolves.toMatchObject({ entries: [
      { kind: 'project', title: 'Книга' }, { kind: 'document', documentId: 'draft', body: 'Рассвет' },
    ] })
    expect(session.readRecoveryProject).toHaveBeenCalledOnce()

    const previous = expect(search()).rejects.toMatchObject({ name: 'AbortError' })
    fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
    await wrapper.vm.loadCloudCatalog()
    await previous
    await flushPromises()
    await expect(search()).resolves.toEqual({ entries: [] })
    await wrapper.vm.lock()
    await expect(search()).rejects.toThrow('unavailable')
    expect(wrapper.vm.accountProjects).toBeNull()
  } finally { wrapper.unmount() }
})

it.each([
  [401, 'invalid_credentials', 'Неверный логин, адрес электронной почты или пароль.'],
  [403, 'account_blocked', 'Аккаунт заблокирован.'],
] as const)('reports %s %s when signing in by email', async (status, code, message) => {
  fixture.login.mockImplementationOnce(() => { throw new ApiError(status, code, 'Server detail') })
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const wrapper = mount(BrowserCloudAccountCard, { global: { plugins: [pinia] } })
  await wrapper.get('input[autocomplete="username"]').setValue('one@example.test')
  await wrapper.get('input[autocomplete="current-password"]').setValue('password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe(message)
  expect(wrapper.get('[data-status]').attributes('data-status')).toBe('logged_out')
  expect(wrapper.get<HTMLInputElement>('input[autocomplete="current-password"]').element.value).toBe('')
  wrapper.unmount()
})

it('refreshes all tiles with one live read, never with a cached retry, and inspects just one project on demand', async () => {
  const ids = ['one', 'two']
  const card = (name: string) => ({ projectId: 'one', metadata: { name, unit: 'symbols', status: 'активен', goal: 100 } })
  const batch = vi.fn()
    .mockResolvedValueOnce(new Map([['one', card('Before')]]))
    .mockResolvedValueOnce(new Map([['one', card('After')]]))
    .mockRejectedValueOnce(new BrowserCloudReadError('invalid_encrypted_history'))
  const single = vi.fn().mockResolvedValue(card('Inspected'))
  let resolveMode!: (mode: number) => void
  const mode = new Promise<number>(resolve => { resolveMode = resolve })
  const session = {
    status: 'unlocked', cloudSyncMode: () => mode, projectPauses: async () => [],
    listCloudProjects: async () => ({cloud_project_ids: [...ids], cloud_project_count: ids.length, max_cloud_projects: 8}),
    readCloudProject: single, readCatalogProjects: batch,
  } as unknown as BrowserCloudAccountSession
  const view = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' }, global: { plugins: [createPinia()] },
  })
  try {
    await flushPromises()
    expect(batch).toHaveBeenCalledWith(ids, expect.any(AbortSignal), 'cached-recovery')
    await view.vm.refreshSection()
    await flushPromises()
    expect(batch).toHaveBeenCalledTimes(2)
    expect(batch).toHaveBeenLastCalledWith(ids, expect.any(AbortSignal), 'recovery')
    expect(single).not.toHaveBeenCalled()
    expect(view.vm.accountProjects).toMatchObject([
      { name: 'After', status: 'active' }, { name: null, status: 'blocked', error: 'project_not_authorized' },
    ])
    await view.vm.refreshSection()
    await flushPromises()
    resolveMode(3)
    await flushPromises()
    expect(batch).toHaveBeenCalledTimes(3)
    expect(view.vm.accountProjects).toMatchObject(ids.map(() => ({
      name: null, status: 'blocked', error: 'invalid_encrypted_history',
    })))
    await view.vm.inspectProject('one')
    expect(single).toHaveBeenCalledExactlyOnceWith('one', expect.any(AbortSignal), 'recovery')
    expect(view.vm.accountProjects?.[0]?.name).toBe('Inspected')
  } finally { view.unmount() }

})
it.each([false, true])('reads a fresh account and quotes effects at dialog opening, empty catalog = %s', async empty => {
  const { header, action } = createGameProfile(crypto.randomUUID(), crypto.randomUUID())
  if (action.kind !== 'genesis') throw new Error('missing genesis')
  const game = { head: header, state: action.base }
  const tile = { projectId: empty ? null : 'one', metadata: { name: 'Before', unit: 'symbols', status: 'активен', goal: 100 }, game }
  const read = vi.fn().mockResolvedValue(tile)
  const preferences = vi.fn().mockResolvedValue({ values: { start_day_time: '03:00:00', game_mode: true } })
  const session = {
    status: 'unlocked', cloudSyncMode: async () => 3, projectPauses: async () => [],
    listCloudProjects: async () => ({
      cloud_project_ids: empty ? [] : ['one'], cloud_project_count: empty ? 0 : 1, max_cloud_projects: 8,
    }),
    preferences, readCloudProject: empty ? vi.fn() : read, readEmptyCatalog: empty ? read : vi.fn(),
  } as unknown as BrowserCloudAccountSession
  const view = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' }, global: { plugins: [createPinia()] },
  })
  try {
    await flushPromises()
    const load = view.vm.loadStreak
    expect(view.getComponent(WorkspaceSummaries).props('loadStreak')).toBe(load)
    vi.useFakeTimers({ toFake: ['Date'] })
    const opened = new Date(2026, 9, 5, 2, 59, 59)
    vi.setSystemTime(opened)
    const start = new Date(opened.getTime() - 3_599_000).toISOString()
    const state = { ...game.state, item_effects: { potions: [['Часовое зелье доходности', start]], draws: [] } }
    read.mockClear().mockResolvedValue({ ...tile, game: { ...game, state }, metadata: { ...tile.metadata, name: 'After' } })
    const signal = new AbortController().signal
    const first = load(signal)
    vi.setSystemTime(new Date(2026, 9, 5, 3))
    await expect(first).resolves.toMatchObject({ writing_day: '2026-10-04', forecast: { coins: 75, experience: 0,
      effects: [{ name: 'Часовое зелье доходности', coins: 25, experience: 0 }] } })
    if (empty) expect(read).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal))
    else {
      expect(read).toHaveBeenCalledExactlyOnceWith('one', expect.any(AbortSignal), 'recovery')
      expect(view.vm.accountProjects?.[0]?.name).toBe('Before')
    }
    await expect(load(signal)).resolves.toMatchObject({ writing_day: '2026-10-05', forecast: { coins: 50 } })
    preferences.mockResolvedValueOnce({ values: { game_mode: false } })
    await expect(load(signal)).resolves.toMatchObject({ forecast: null })
    read.mockRejectedValueOnce(new BrowserCloudReadError('invalid_encrypted_history'))
    await expect(load(signal)).rejects.toBeInstanceOf(BrowserCloudReadError)
    const cancelled = new AbortController()
    const pending = load(cancelled.signal)
    cancelled.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  } finally { vi.useRealTimers(); view.unmount() }
})

it.each([['texts', 'document', 'документы'], ['maps', 'map', 'карты'], ['notes', 'note', 'заметки']] as const)(
  'does not present a withheld %s catalog as empty', async (section, group, label) => {
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    fixture.status = 'unlocked'
    const session = Object.assign(new BrowserCloudAccountSession(), {
      cloudSyncMode: async () => 3, projectPauses: async () => [],
      readCloudProject: async (projectId: string) => ({ projectId, metadata: { name: 'Novel' }, blockedGroups: [group] }),
    })
    const wrapper = mount(BrowserCloudAccountCard, {
      props: { session, workspacePage: true, section }, global: { plugins: [pinia] },
    })
    try {
      await flushPromises()
      expect(wrapper.get('[data-testid=withheld-materials]').text()).toContain(label)
      expect(wrapper.find('[data-testid=server-cloud-project-catalog]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

it('warns about withheld groups and stops structural writes on a partial Web refresh', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  fixture.status = 'unlocked'
  fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
  const session = Object.assign(new BrowserCloudAccountSession(), {
    blockedGroups: ['activity', 'map'], cloudSyncMode: async () => 3,
    projectPauses: async () => [], readEmptyCatalog: vi.fn().mockResolvedValue(null),
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' }, global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('прогресс и игра, карты')
    expect(wrapper.find('[data-testid=new-project]').exists()).toBe(false)
    expect(wrapper.find('[data-testid=new-folder]').exists()).toBe(false)
    await wrapper.get('.sync-all-button').trigger('click')
    await flushPromises()
    expect(useNotificationsStore(pinia).notifications).toMatchObject([{ kind: 'warning', syncPhase: 'finished' }])
  } finally { wrapper.unmount() }
})

it('keeps one manual Web progress notice until the existing server read finishes, including an empty catalog', async () => {
  const { BrowserCloudAccountSession } = await import('@/platform/web/cloudAccountSession')
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  fixture.status = 'unlocked'
  fixture.cloudResponse = { cloud_project_ids: [], cloud_project_count: 0, max_cloud_projects: 8 }
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3,
    projectPauses: async () => [],
    readEmptyCatalog: vi.fn().mockResolvedValue(null),
  })
  const journal = vi.fn()
  Object.assign(session, { diagnostics: { record: journal } })
  const listing = vi.spyOn(session, 'listCloudProjects')
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' }, global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    const notifications = useNotificationsStore(pinia)
    expect(notifications.activeSync).toBeUndefined()
    const button = wrapper.get('.sync-all-button')
    listing.mockClear()
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => { finish = resolve })
    session.readEmptyCatalog.mockClear().mockReturnValueOnce(pending)
    await button.trigger('click')
    await flushPromises()
    expect(notifications.activeSync?.syncPhase).toBe('refresh')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(listing).toHaveBeenCalledOnce()
    expect(session.readEmptyCatalog).toHaveBeenCalledOnce()
    finish(null)
    await flushPromises()
    expect(notifications.activeSync).toBeUndefined()
    expect(notifications.notifications[0]?.kind).toBe('warning')
    session.readEmptyCatalog.mockResolvedValueOnce({
      projectId: null, catalog: { heads: new Map(), projects: {} }, cursor: 0, catalogEpoch: 1, linearAccount: true,
    })
    await button.trigger('click')
    await flushPromises()
    expect(notifications.notifications).toMatchObject([{ kind: 'success', syncPhase: 'finished' }])
    fixture.cloudFailure = true
    await button.trigger('click')
    await flushPromises()
    expect(notifications.notifications).toMatchObject([{ kind: 'warning', syncPhase: 'finished' }])
    expect(journal.mock.calls.map(call => call[2])).toEqual(['failed', 'succeeded', 'failed'])
  } finally { wrapper.unmount() }
})

it.each(['project', 'texts'] as const)('finds a Web %s row by its stage name', async section => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  fixture.status = 'unlocked'
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3, projectPauses: async () => [],
    readCloudProject: async (projectId:string) => ({
      projectId, metadata:{ name:'Роман', status:'активен', unit:'symbols', goal:1000, infinite:false },
      structure:{stages:[{header:{entity_id:'s'},stage:{name:'Морской пролог',work_method:'app'}}]},
      documentIndex:[{id:'d',stage_id:'s',updated_at:null}],
    }),
  })
  const wrapper = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section }, global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    const search = wrapper.get(section === 'project' ? '#project-search' : '#texts-search')
    const item = section === 'project' ? '.project-card' : '.document-link'
    expect(search.attributes('placeholder')).toBe('Поиск по проектам и этапам')
    await search.setValue('  ПРОЛ  ')
    expect(wrapper.get(item).text()).toContain('Роман')
    await search.setValue('несуществующий')
    expect(wrapper.find(item).exists()).toBe(false)
    await search.setValue('ром')
    expect(wrapper.get(item).text()).toContain('Роман')
  } finally { wrapper.unmount() }
})

it('opens the same activity chart for the full Web catalog, including edits with zero growth', async () => {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  fixture.status = 'unlocked'
  const session = Object.assign(new BrowserCloudAccountSession(), {
    cloudSyncMode: async () => 3, projectPauses: async () => [],
    readCloudProject: async (projectId: string) => ({
      projectId, metadata: { name: 'Роман', status: 'активен', unit: 'symbols', goal: 1000, infinite: false },
      structure: { stages: [{ header: { entity_id: 's' }, stage: { name: 'Эпилог', work_method: 'app' } }] },
      progress: [{ project_id: projectId, stage_id: 's', entries: [
        {writing_day: todayIsoDate(), delta: '0.000000', edited_symbols: 32, new_total: '10.000000'},
      ] }],
    }),
  })
  const view = mount(BrowserCloudAccountCard, {
    props: { session, workspacePage: true, section: 'project' }, global: { plugins: [pinia] },
  })
  try {
    await flushPromises()
    expect(view.get('.workspace-summary--today').text()).toContain('0 символов')
    await view.get('.workspace-summary--today').trigger('click')
    expect(view.get('dialog .stages').text()).toContain('Эпилог')
    expect(view.get('dialog .day-detail').text()).toContain('32 символа')
    expect(view.get('dialog polyline').attributes('points')!.split(' ')).toHaveLength(7)
  } finally { view.unmount() }
})

it('starts with compact phone cards and remembers large covers without resetting search', async () => {
  fixture.status = 'unlocked'
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  })
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('599px') }))
  const open = async () => {
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    const view = mount(BrowserCloudAccountCard, {
      props: { workspacePage: true, section: 'project' }, global: { plugins: [pinia] },
    })
    await flushPromises()
    return view
  }
  try {
    const first = await open()
    expect(first.vm.notificationHost).toBe(first.get('.page-header__actions .phone-notifications').element)
    expect(first.get('.view-switch').attributes('aria-label')).toBe('Крупные обложки')
    expect(first.find('.compact-cards').exists()).toBe(true)
    await first.get('#project-search').setValue('test')
    await first.get('.view-switch').trigger('click')
    expect((first.get('#project-search').element as HTMLInputElement).value).toBe('test')
    first.unmount()
    const second = await open()
    expect(second.get('.view-switch').attributes('aria-label')).toBe('Компактный список')
    expect(second.find('.compact-cards').exists()).toBe(false)
    await second.get('.view-switch').trigger('click')
    expect(second.find('.compact-cards').exists()).toBe(true)
    second.unmount()
  } finally {
    vi.unstubAllGlobals()
  }
})
