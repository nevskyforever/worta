import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/platform/runtime', () => ({ currentPlatform: vi.fn(() => 'tauri') }))
vi.mock('@/platform/desktopCloud', () => ({ desktopCloudEnabled: () => true }))
vi.mock('@/services/localNoteWrites', () => ({ onLocalNoteWrite: vi.fn().mockResolvedValue(() => {}) }))

import type { CurrentUserCryptoRecord } from '@/api/accountCrypto'
import type { NoteSyncOrchestratorResult } from '@/cloud/noteSyncOrchestrator'
import {
  configureCloudSessionProjectLoaderForTests,
  configureCloudSessionRuntimeFactoryForTests,
  useCloudSessionStore,
  type CloudSessionRuntime,
} from '@/stores/cloudSession'
import { MetadataImportContinuationError } from '@/cloud/projectMetadataMigrationRuntime'
import CloudSyncSettingsCard from './CloudSyncSettingsCard.vue'

const RECORD: CurrentUserCryptoRecord = {
  provisioned: true,
  password: {
    crypto_version: 1, wrapping_version: 1,
    kdf: { kdf_version: 1, algorithm: 'argon2id13', salt: 'salt', opslimit: 2, memlimit: 67108864 },
    nonce: 'nonce', ciphertext: 'ciphertext',
  },
  recovery: { crypto_version: 1, wrapping_version: 1, nonce: 'recovery-nonce', ciphertext: 'recovery-ciphertext' },
}
const CYCLE: NoteSyncOrchestratorResult = { stages: [], sealed: [], uploaded: 0, pulled: [], applied: [], blocked: [], errors: [], hasRemainingWork: false }
const REGISTRY = { readyForCycle: true, readyForNormalCycle: true, reasons: [], remote: [], local: [], currentCursor: 0 }
const PROJECT = '123e4567-e89b-42d3-a456-426614174010'
const DEVICE = '123e4567-e89b-42d3-a456-426614174001'
const TOKEN = '123e4567-e89b-42d3-a456-426614174020'

function runtime(): CloudSessionRuntime {
  return {
    login: vi.fn().mockResolvedValue({ context: { username: 'normal-user' } }),
    cryptoRecord: vi.fn().mockResolvedValue(RECORD),
    beginCryptoProvisioning: vi.fn(), submitCryptoProvisioning: vi.fn(), reconcileCryptoProvisioning: vi.fn(),
    unlock: vi.fn().mockResolvedValue({ identity: {}, registry: REGISTRY }),
    reconcileProjects: vi.fn().mockResolvedValue(REGISTRY), preflightLocalProject: vi.fn().mockResolvedValue([]),
    bootstrapLocalProject: vi.fn(), importRemoteProject: vi.fn(), setProjectPaused: vi.fn().mockResolvedValue(REGISTRY),
    retry: vi.fn().mockResolvedValue(CYCLE),
    lock: vi.fn().mockResolvedValue(undefined), logout: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined),
  } as unknown as CloudSessionRuntime
}

describe('CloudSyncSettingsCard', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }

    setActivePinia(createPinia())
    configureCloudSessionRuntimeFactoryForTests(null)
    configureCloudSessionProjectLoaderForTests(async () => [])
  })

  it('shows unlock separately from a bounded cycle and never labels it as fully synced', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(); cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })

    expect(wrapper.text()).toContain('Войти в облачный аккаунт')
    await wrapper.find('input[autocomplete="off"]:not([type])').setValue('normal-user')
    await wrapper.find('input[type="password"][autocomplete="off"]').setValue('account-password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Введите пароль шифрования')

    await cloud.unlock('separate-e2ee-password')
    await flushPromises()
    expect(wrapper.text()).toContain('Готово к синхронизации')
    expect(wrapper.text()).not.toContain('Последний ограниченный цикл завершён')
    expect(wrapper.text()).not.toContain('Все данные синхронизированы')
    wrapper.unmount()
  })

  it('allows another password and sync attempt after decryption failed', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    const instance = runtime()
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const cloud = useCloudSessionStore(); cloud.initialize()
    await cloud.login('user', 'test')
    vi.mocked(instance.unlock).mockRejectedValueOnce(Object.assign(new Error(), {code: 'decrypt_failed'}))
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await wrapper.get('input[type=password]').setValue('wrong')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(cloud.status).toBe('key_locked')
    expect(wrapper.text()).toContain('Проверьте пароль шифрования')
    expect(wrapper.get('button[type=submit]').text()).toBe('Синхронизировать')
    expect((wrapper.get('input[type=password]').element as HTMLInputElement).value).toBe('')
    await wrapper.get('input[type=password]').setValue('correct')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(instance.unlock).toHaveBeenLastCalledWith('correct')
    expect(cloud.status).toBe('ready')
    wrapper.unmount()
  })

  it('keeps one sync command after a failed notification load and shows only real decisions', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(); cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    cloud.canRunCycle = false
    cloud.incompleteSync = true
    cloud.status = 'retryable_error'
    cloud.failedPhase = 'Уведомления'
    cloud.errorMessage = 'duplicate'
    cloud.preferenceState = 'error'
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    expect(wrapper.get('[role="status"]').text()).toContain('Уведомления')
    expect(wrapper.text()).not.toContain('duplicate')
    expect(wrapper.findAll('button').filter(b => b.text() === 'Синхронизировать')).toHaveLength(1)
    expect(wrapper.find('details').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Проверить|Опубликовать|Восстановить|Повторить/)
    cloud.gameAuthority = { blockers: [], rewards: [], owners: [
      { owner_key: 'account', state: 'conflict', tips: ['one','two'], versions: [], blocker: null, blockers: [], local: null },
    ] }
    cloud.blockedEventCodes = ['game_noncommutative_conflict', 'document_unsupported_extension', 'document_unsupported_extension']
    cloud.blockedEvents = ['game', 'doc1', 'doc2']
    await flushPromises()
    expect(wrapper.text().match(/Игровой прогресс ожидает синхронизации/g)).toHaveLength(1)
    expect(wrapper.findAll('.cloud-sync-card__blockers li')).toHaveLength(1)
    cloud.blockedEventCodes = []
    cloud.blockedEvents = []
    expect(wrapper.text()).not.toMatch(/Оставить выбранную историю|Выберите историю/)
    expect(wrapper.find('.game-authority select, .game-authority button').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Загрузить настройки сервера|Использовать настройки этого устройства/)
    expect(wrapper.text()).toContain('Локальные изменения сохранены.')
    expect(wrapper.text()).not.toMatch(/Проверить|Опубликовать|Восстановить|Технические сведения/)
    cloud.gameAuthority!.owners[0]!.state = 'blocked'
    cloud.gameAuthority!.owners[0]!.blocker = 'game_unsupported_local_mutation'
    await flushPromises()
    expect(wrapper.text()).toContain('Не удалось подтвердить отправку в облако.')
    cloud.gameAuthority!.owners[0]!.state = 'active'
    cloud.gameAuthority!.owners[0]!.blocker = null
    await flushPromises()
    expect(wrapper.find('.game-authority').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps sync available and shows pending progress, map and document checks without version selectors', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(); cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    vi.spyOn(cloud, 'refreshProjects').mockResolvedValue()
    cloud.projects = [{ projectId: PROJECT, name: 'Роман', origin: 'local', status: 'initial_sync_completed',
      connectionAvailable: false, mode: 'upload_existing', reason: null }]
    cloud.noteAuthority[PROJECT] = {state:'conflict',activated:true,candidates:[]}
    const owner = {entity_id:'project', stage_id:null, state:'conflict', blocker:null, tips:['one','two'], versions:[], local:null}
    cloud.progressAuthority[PROJECT] = {owners:[{...owner}]}
    cloud.mapAuthority[PROJECT] = {owners:[{...owner}, {...owner,entity_id:'stage'}]}
    cloud.documentAuthority[PROJECT] = {owners:[{...owner}]}
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    expect(wrapper.findAll('button').some(b => b.text() === 'Синхронизировать' && !b.element.disabled)).toBe(true)
    await wrapper.get('[data-testid=choose-sync-projects]').trigger('click')
    expect(wrapper.get('details').text()).not.toContain('Использовать эту версию')
    expect(wrapper.text()).not.toContain('Сохранены разные версии заметки')
    for (const title of ['Синхронизация истории прогресса','Синхронизация карт','Синхронизация документов'])
      expect(wrapper.get('details').text()).toContain(title)
    expect(wrapper.get('details').text().match(/автоматически применит самую свежую версию/g)).toHaveLength(3)
    expect(wrapper.get('details').find('select').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Выберите историю|выберите версию|выберите результат/i)
    cloud.documentAuthority[PROJECT] = {owners:[{...owner, state:'blocked', blocker:'document_unsupported_extension'}]}
    await flushPromises()
    expect(wrapper.get('details').text()).toContain('Документ пока нельзя безопасно синхронизировать')
    wrapper.unmount()
  })

  it('requires native preflight and a second confirmation before project registration', async () => {
    const instance = runtime()
    instance.projectCapacity = vi.fn().mockResolvedValueOnce({used:0,limit:2}).mockResolvedValueOnce({used:0,limit:2}).mockResolvedValue({used:1,limit:2})
    const record = {
      project_id: PROJECT, account_id: 'local-account', device_id: DEVICE, bootstrap_id: TOKEN,
      mode: 'upload_existing' as const, phase: 'ready' as const, remote_state: 'active' as const,
      initial_event_count: 1, initial_local_ordinal_hi: 1, remote_high_water: 1,
      initial_max_server_sequence: 1, blocked_reason: null,
    }
    const readyRegistry = {
      ...REGISTRY,
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const, initial_event_count: 1, initial_max_server_sequence: 1 }],
      local: [record], currentCursor: 1,
    }
    ;(instance.bootstrapLocalProject as ReturnType<typeof vi.fn>).mockImplementation(async (_projectId, report) => {
      report?.('registering'); report?.('preparing_initial_notes'); report?.('uploading_initial_notes')
      report?.('completing_registration'); report?.('pulling_remote_notes'); report?.('initial_sync_completed')
      return { project: record, registry: readyRegistry, cycle: CYCLE, hasRemainingWork: false }
    })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Роман' }])
    const pinia = createPinia(); setActivePinia(pinia)
    const cloud = useCloudSessionStore(); cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await cloud.login('normal-user', 'account-password')
    await cloud.unlock('e2ee-password')
    await flushPromises()
    expect(wrapper.find("[data-testid=admin-panel]").exists()).toBe(false)
    cloud.canAdminister = true
    await flushPromises()
    expect(wrapper.find("[data-testid=admin-panel]").exists()).toBe(true)
    cloud.canAdminister = false

    expect(wrapper.find('.cloud-project').exists()).toBe(false)
    await wrapper.get('[data-testid=choose-sync-projects]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid=sync-capacity]').text()).toContain('2 из 2')
    const toggle = () => wrapper.get<HTMLInputElement>('[data-testid=project-sync-toggle]')
    await toggle().trigger('click'); await flushPromises()
    expect(instance.preflightLocalProject).toHaveBeenCalledWith(PROJECT)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Подтвердить первоначальное подключение')

    const confirm = wrapper.findAll('button').find(button => button.text().includes('Подтвердить первоначальное подключение'))
    await confirm!.trigger('click'); await flushPromises()
    expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1)
    expect(wrapper.get('[data-testid=sync-capacity]').text()).toContain('1 из 2')
    expect(toggle().element.checked).toBe(true)
    vi.mocked(instance.setProjectPaused).mockResolvedValueOnce({
      ...readyRegistry, local:[{...record,phase:'paused'}], readyForCycle:false, readyForNormalCycle:false,
    }).mockResolvedValueOnce(readyRegistry)
    await toggle().trigger('click'); await flushPromises()
    expect(instance.setProjectPaused).toHaveBeenCalledWith(PROJECT,true)
    expect(toggle().element.checked).toBe(false)
    await toggle().trigger('click'); await flushPromises()
    expect(instance.setProjectPaused).toHaveBeenCalledWith(PROJECT,false)
    expect(toggle().element.checked).toBe(true)
    expect(wrapper.text()).toContain('Обмен изменениями завершён')
    expect(wrapper.text()).toContain('Пауза действует только на выбранный проект')
    expect(wrapper.text()).not.toContain('Полностью синхронизировано')
    wrapper.unmount()
  })

  it('allows authenticated cloud metadata to supply the imported project name', async () => {
    const instance = runtime()
    const remoteRegistry = {
      ...REGISTRY,
      remote: [{
        project_id: PROJECT,
        bootstrap_id: TOKEN,
        origin_device_id: DEVICE,
        state: 'active' as const,
        initial_event_count: 1,
        initial_max_server_sequence: 1,
      }],
    }
    ;(instance.reconcileProjects as ReturnType<typeof vi.fn>).mockResolvedValue(remoteRegistry)
    ;(instance.unlock as ReturnType<typeof vi.fn>).mockResolvedValue({ identity: {}, registry: remoteRegistry })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const pinia = createPinia(); setActivePinia(pinia)
    const cloud = useCloudSessionStore(); cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })

    await cloud.login('normal-user', 'account-password')
    await cloud.unlock('e2ee-password')
    await flushPromises()
    await wrapper.get('[data-testid=choose-sync-projects]').trigger('click')
    const startImport = wrapper.findAll('button').find(button => button.text().includes('Импортировать на это устройство'))
    expect(startImport).toBeDefined()
    await startImport!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Название для проекта без облачных настроек')
    expect(wrapper.get('form.cloud-sync-card__inline-form input').attributes('required')).toBeUndefined()
    expect(wrapper.text()).toContain('Введите название только при отсутствии этих настроек')
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    ;(instance.importRemoteProject as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new MetadataImportContinuationError(16))
    await wrapper.find('form.cloud-sync-card__inline-form').trigger('submit'); await flushPromises()
    expect(wrapper.text()).toContain('Проверенные страницы сохранены. Повторите импорт')
    expect(cloud.projects[0]?.status).toBe('import_available')
    expect(wrapper.findAll('button').some(button => button.text().includes('Импортировать на это устройство'))).toBe(true)
    wrapper.unmount()
  })
})

it('shows only project and phase during sync, and sends remember consent', async () => {
  const pinia = createPinia(); setActivePinia(pinia)
  const instance = runtime()
  configureCloudSessionRuntimeFactoryForTests(() => instance)
  const cloud = useCloudSessionStore(); cloud.initialize()
  const wrapper = mount(CloudSyncSettingsCard, {
    global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
  })
  await wrapper.get('input[autocomplete="off"]:not([type])').setValue('normal-user')
  await wrapper.get('input[type="password"][autocomplete="off"]').setValue('account-password')
  await wrapper.get('.remember input').setValue(true)
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(instance.login).toHaveBeenCalledWith('normal-user', 'account-password', true)
  expect(wrapper.get('.remember').text()).toContain('Доверять этому устройству')
  expect(wrapper.get<HTMLInputElement>('.remember input').element.checked).toBe(false)
  await wrapper.get('.remember input').setValue(true)
  await wrapper.get('input[type=password]').setValue('encryption-password')
  await wrapper.get('form').trigger('submit')
  await flushPromises()
  expect(instance.unlock).toHaveBeenCalledWith('encryption-password', 'save')
  cloud.syncingAll = true
  cloud.syncProgress = { projectName:'Роман', project:1, count:3, phase:'Карты', step:5, total:25 }
  await flushPromises()
  const progress = wrapper.get('[data-testid="sync-progress"]')
  expect(progress.text()).toContain('Роман')
  expect(progress.text()).toContain('Карты')
  expect(progress.text()).not.toContain('Цикл')
  expect((progress.get('progress').element as HTMLProgressElement).value).toBe(5)
  cloud.syncProgress = { ...cloud.syncProgress, project:0, phase:'Уведомления' }
  await flushPromises()
  expect(progress.text()).toBe('Уведомления')
  wrapper.unmount()
})
