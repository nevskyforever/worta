import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/platform/runtime', () => ({ currentPlatform: vi.fn(() => 'tauri'), openExternalUrl: vi.fn() }))
vi.mock('@/platform/desktopCloud', () => ({ desktopCloudEnabled: () => true }))
vi.mock('@/services/localNoteWrites', () => ({ onLocalNoteWrite: vi.fn().mockResolvedValue(() => {}) }))

import type { CurrentUserCryptoRecord } from '@/api/accountCrypto'
import { ApiError } from '@/api/client'
import { confirmationFor, type LegalDocument } from '@/api/legalDocuments'
import { openExternalUrl } from '@/platform/runtime'
import DesktopLegalReview from '@/components/agreement/DesktopLegalReview.vue'
import { useLocaleStore } from '@/stores/locale'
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
const AGREEMENT: LegalDocument = {
  document_id: 'wotra.user_agreement', document_type: 'user_agreement', title: 'Соглашение', content: 'Текст соглашения',
  revision: '1', language: 'ru', content_checksum: '1'.repeat(64), mandatory: true,
  requires_explicit_acceptance: true, accepted: true,
}

function runtime(): CloudSessionRuntime {
  return {
    login: vi.fn().mockResolvedValue({ context: { username: 'normal-user' } }),
    beginLegalReview: vi.fn().mockResolvedValue({ documents: [AGREEMENT], missing_required_document_ids: [] }),
    acceptLegalDocuments: vi.fn(),
    cryptoRecord: vi.fn().mockResolvedValue(RECORD),
    beginCryptoProvisioning: vi.fn(), submitCryptoProvisioning: vi.fn(), reconcileCryptoProvisioning: vi.fn(),
    unlock: vi.fn().mockResolvedValue({ identity: {}, registry: REGISTRY }),
    reconcileProjects: vi.fn().mockResolvedValue(REGISTRY), preflightLocalProject: vi.fn().mockResolvedValue([]),
    bootstrapLocalProject: vi.fn(), importRemoteProject: vi.fn(), recoverExistingProject: vi.fn(), setProjectPaused: vi.fn().mockResolvedValue(REGISTRY),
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

  it('keeps the public link outside the sign-in card and resets every checkbox on a revision change', async () => {
    const instance = runtime()
    const consent: LegalDocument = { ...AGREEMENT, document_id: 'wotra.personal_data_consent', accepted: false,
      document_type: 'personal_data_consent', title: 'Согласие', content: 'Отдельный текст согласия', content_checksum: '2'.repeat(64) }
    const policy: LegalDocument = { ...AGREEMENT, document_id: 'wotra.privacy_policy', document_type: 'privacy_policy',
      title: 'Политика', content: 'Полная политика\nПоследний абзац', mandatory: false, requires_explicit_acceptance: false }
    const updated = { ...consent, revision: '2', content: 'Новый текст согласия', content_checksum: '3'.repeat(64) }
    vi.mocked(instance.beginLegalReview)
      .mockResolvedValueOnce({ documents: [policy, AGREEMENT, consent], missing_required_document_ids: [consent.document_id] })
      .mockResolvedValueOnce({ documents: [policy, AGREEMENT, updated], missing_required_document_ids: [consent.document_id] })
    vi.mocked(instance.acceptLegalDocuments)
      .mockRejectedValueOnce(new ApiError(409, 'legal_document_version_changed', 'private detail'))
      .mockResolvedValueOnce({ documents: [policy, AGREEMENT, { ...updated, accepted: true }], missing_required_document_ids: [] })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const pinia = createPinia()
    useLocaleStore(pinia).language = 'ru'
    const cloud = useCloudSessionStore(pinia)
    cloud.initialize()
    const wrapper = mount(DesktopLegalReview, {
      slots: { default: CloudSyncSettingsCard },
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    const signup = wrapper.get('a[href$="/register"]')
    expect(signup.text()).toBe('Регистрация')
    await signup.trigger('click')
    expect(openExternalUrl).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/[^/]+\/register$/))
    expect(wrapper.find('a[href*="/legal/"]').exists()).toBe(false)
    await cloud.login('user', 'test')
    expect(wrapper.find('a[href$="/register"]').exists()).toBe(false)
    expect(wrapper.get('.cloud-sync-card').text()).not.toContain('Последний абзац')
    expect(wrapper.findAll('dialog[open]')).toHaveLength(1)
    const currentText = () => wrapper.get('[role=tabpanel]:not([hidden])').text()
    expect(currentText()).toContain('Последний абзац')
    await wrapper.findAll('[role=tab]')[2]!.trigger('click')
    expect(currentText()).toContain('Отдельный текст согласия')
    expect(wrapper.find('input[type=password]').exists()).toBe(false)
    const fields = () => wrapper.findAll<HTMLInputElement>('input[type=checkbox]')
    expect(fields()).toHaveLength(2)
    expect(fields().every(field => !field.element.checked)).toBe(true)
    await fields()[0]!.setValue(true)
    await wrapper.get('dialog').trigger('cancel')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(cloud.status).toBe('legal_required')
    expect(instance.acceptLegalDocuments).not.toHaveBeenCalled()
    await wrapper.get('button[aria-haspopup=dialog]').trigger('click')
    expect(wrapper.findAll('dialog[open]')).toHaveLength(1)
    expect(fields().every(field => !field.element.checked)).toBe(true)
    await fields()[0]!.setValue(true)
    expect(wrapper.get<HTMLButtonElement>('button[type=submit]').element.disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(instance.acceptLegalDocuments).not.toHaveBeenCalled()
    await fields()[1]!.setValue(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Редакция условий изменилась')
    await wrapper.findAll('[role=tab]')[2]!.trigger('click')
    expect(currentText()).toContain('Новый текст согласия')
    expect(wrapper.text()).not.toContain('private detail')
    expect(fields().every(field => !field.element.checked)).toBe(true)
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    await fields()[0]!.setValue(true)
    await fields()[1]!.setValue(true)
    expect(wrapper.get<HTMLButtonElement>('dialog button[type=submit]').element.disabled).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(instance.acceptLegalDocuments).toHaveBeenLastCalledWith('ru', [confirmationFor(AGREEMENT), confirmationFor(updated)])
    expect(cloud.status).toBe('key_locked')
    expect(wrapper.find('dialog').exists()).toBe(false)
    expect(wrapper.find('input[type=password]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('re-reads legal status in the dialog after an ambiguous confirmation without replaying it', async () => {
    const instance = runtime()
    const terms = { ...AGREEMENT, accepted: false }
    vi.mocked(instance.beginLegalReview).mockResolvedValueOnce({
      documents: [terms], missing_required_document_ids: [terms.document_id],
    })
    vi.mocked(instance.acceptLegalDocuments).mockRejectedValueOnce(new Error('private response'))
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const pinia = createPinia()
    const cloud = useCloudSessionStore(pinia)
    cloud.initialize()
    const wrapper = mount(DesktopLegalReview, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await cloud.login('user', 'test')
    await wrapper.get('input[type=checkbox]').setValue(true)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.find('input[type=checkbox]').exists()).toBe(false)
    expect(wrapper.get('[role=alert]').text()).not.toContain('private response')
    expect(instance.cryptoRecord).not.toHaveBeenCalled()
    await wrapper.get('.legal-review__actions button:not(.nf-button--secondary)').trigger('click')
    await flushPromises()
    expect(instance.beginLegalReview).toHaveBeenCalledTimes(2)
    expect(instance.acceptLegalDocuments).toHaveBeenCalledOnce()
    expect(cloud.status).toBe('key_locked')
    expect(wrapper.find('dialog').exists()).toBe(false)
    wrapper.unmount()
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

  it('reads the shared storage meter only while the Desktop account is unlocked', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    useLocaleStore(pinia).language = 'ru'
    const instance = runtime()
    instance.storageUsage = vi.fn().mockResolvedValue({
      used_bytes: 20 * 1024 ** 2, quota_bytes: 25 * 1024 ** 2, free_bytes: 5 * 1024 ** 2,
    })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const cloud = useCloudSessionStore(); cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await cloud.login('user', 'test')
    expect(instance.storageUsage).not.toHaveBeenCalled()
    await cloud.unlock('key')
    await flushPromises()
    expect(wrapper.get('[role=meter]').attributes('aria-valuenow')).toBe('80')
    expect(wrapper.get('.storage-meter[data-level=warning]').text()).toContain('Свободно · 5 МиБ')
    await wrapper.get('[data-testid=cloud-account-lock]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.storage-meter').exists()).toBe(false)
    expect(instance.storageUsage).toHaveBeenCalledOnce()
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

  it('explains an unbound local copy before opening project settings without exposing project data', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    const instance = runtime()
    const missing = {
      ...REGISTRY, readyForCycle: false, readyForNormalCycle: false,
      reasons: [`missing_local_binding:${PROJECT}`],
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
        initial_event_count: 0, initial_max_server_sequence: 0 }],
    }
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(missing)
    vi.mocked(instance.recoverExistingProject).mockRejectedValue('local_binding_unproven')
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'PRIVATE_NAME' }])
    const cloud = useCloudSessionStore(); cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    await flushPromises()
    expect(instance.recoverExistingProject).toHaveBeenCalledOnce()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    const status = wrapper.get('[role="status"]').text()
    expect(status).toContain('связь с облачной версией не подтверждена')
    expect(status).not.toContain('Часть изменений')
    expect(status).not.toMatch(/PRIVATE_NAME|missing_local_binding/)
    expect(status).not.toContain(PROJECT)
    expect(wrapper.find('[data-testid="sync-progress"]').exists()).toBe(false)
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps confirmed history visible between attempts without claiming the entire exchange is complete', async () => {
    const pinia = createPinia()
    const locale = useLocaleStore(pinia)
    locale.language = 'ru'
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(pinia)
    cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    cloud.status = 'blocked'
    cloud.canRunCycle = false
    cloud.incompleteSync = true
    cloud.bindingProgress = { state: 'waiting', confirmed: 0, total: 1000 }
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    const status = wrapper.get('.cloud-sync-card__status')
    expect(status.attributes('role')).toBe('status')
    expect(status.get('progress').attributes('aria-label')).toBe('История изменений')
    expect(status.get('progress').attributes('value')).toBe('0')
    expect(status.get('progress').attributes('max')).toBe('1000')
    expect(status.text()).toContain('Синхронизация продолжится автоматически.')
    const total = new Intl.NumberFormat('ru').format(1000)
    expect(status.text()).toContain(`Подтверждено 0 из ${total}`)
    expect(status.text()).toMatch(/0\s*%/)
    expect(status.text()).not.toContain('Часть изменений')
    cloud.status = 'syncing'
    cloud.syncingAll = true
    cloud.syncProgress = { phase: 'Карты', step: 7, total: 8, projectName: 'PRIVATE_NAME', project: 1, count: 3 }
    cloud.bindingProgress = { state: 'applying', confirmed: 999, total: 1000 }
    await flushPromises()
    expect(status.findAll('progress')).toHaveLength(1)
    expect(status.get('progress').attributes('aria-valuetext')).toBe(`Подтверждено 999 из ${total}`)
    expect(status.text()).toContain('Применяем изменения.')
    expect(status.text()).toMatch(/99\s*%/)
    expect(status.text()).not.toMatch(/100\s*%|PRIVATE_NAME|Карты/)
    cloud.bindingProgress = { state: 'checking', confirmed: 1000, total: 1000 }
    await flushPromises()
    expect(status.text()).toContain('Проверяем связь с облачными проектами.')
    expect(status.text()).toMatch(/100\s*%/)
    expect(status.text()).not.toMatch(/заверш[её]н/)
    locale.language = 'en'
    locale.messages = { 'Подтверждено {confirmed} из {total}': '{confirmed} of {total} confirmed' }
    await flushPromises()
    expect(status.get('progress').attributes('aria-valuetext')).toBe('1,000 of 1,000 confirmed')
    cloud.bindingProgress = null
    await flushPromises()
    expect(status.text()).toContain('Синхронизация выполняется')
    expect(status.text()).toMatch(/87\s*%/)
    expect(status.text()).not.toContain('История изменений')
    wrapper.unmount()
  })

  it('omits unknown history counts, explains remaining registration work, and clears progress on lock', async () => {
    const pinia = createPinia()
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(pinia)
    cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    cloud.status = 'syncing'
    cloud.syncingAll = true
    cloud.syncProgress = { phase: '', step: 5, total: 10, projectName: '', project: 0, count: 0 }
    cloud.bindingProgress = { state: 'applying', confirmed: 3, total: 4 }
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    const status = wrapper.get('.cloud-sync-card__status')
    expect(status.text()).toMatch(/75\s*%/)
    for (const [confirmed, total] of [[null, 8], [2, null], [0, 0], [9, 8], [-1, 8]] as const) {
      cloud.bindingProgress = { state: 'checking', confirmed, total }
      await flushPromises()
      expect(status.get('progress').attributes('value')).toBeUndefined()
      expect(status.get('progress').attributes('aria-valuetext')).toBeUndefined()
      expect(status.text()).not.toMatch(/Подтверждено|%/)
    }
    cloud.syncingAll = false
    cloud.status = 'blocked'
    cloud.bindingProgress = { state: 'initializing', confirmed: null, total: null }
    await flushPromises()
    expect(status.text()).toContain('на другом устройстве')
    expect(status.get('progress').attributes('value')).toBeUndefined()
    await cloud.lock()
    await flushPromises()
    expect(status.find('progress').exists()).toBe(false)
    expect(status.text()).not.toContain('История изменений')
    wrapper.unmount()
  })

  it('retains the last confirmed history when a partial import waits and the next attempt loses its connection', async () => {
    const pinia = createPinia()
    const instance = runtime()
    const project = {
      project_id: PROJECT, account_id: 'account', device_id: DEVICE, bootstrap_id: TOKEN,
      mode: 'import_remote' as const, phase: 'captured' as const, remote_state: 'active' as const,
      initial_event_count: 0, initial_local_ordinal_hi: 0, remote_high_water: 10,
      initial_max_server_sequence: null, blocked_reason: null,
    }
    const partial = { ...REGISTRY, readyForNormalCycle: false, local: [project], currentCursor: 10,
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
        initial_event_count: 0, initial_max_server_sequence: 0 }] }
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: partial })
    vi.mocked(instance.reconcileProjects).mockResolvedValue(partial)
    vi.mocked(instance.recoverExistingProject)
      .mockImplementationOnce(async (_, __, report) => {
        report?.('remaining_work', { confirmed: 6, total: 10 })
        return { project, registry: partial, hasRemainingWork: true }
      })
      .mockRejectedValueOnce(new ApiError(0, 'network_error', 'private detail'))
    configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'PRIVATE_NAME' }])
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const cloud = useCloudSessionStore(pinia)
    cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    await flushPromises()
    const status = wrapper.get('.cloud-sync-card__status')
    expect(instance.recoverExistingProject).toHaveBeenCalledExactlyOnceWith(PROJECT, 'PRIVATE_NAME', expect.any(Function))
    expect(status.text()).toContain('Синхронизация продолжится автоматически.')
    expect(status.text()).toContain('Подтверждено 6 из 10')
    expect(status.text()).toMatch(/60\s*%/)
    await cloud.syncAll()
    await flushPromises()
    expect(instance.recoverExistingProject).toHaveBeenCalledTimes(2)
    expect(status.text()).toContain('Нет связи с сервером. Повторим попытку автоматически.')
    expect(status.text()).toContain('Подтверждено 6 из 10')
    expect(status.text()).not.toMatch(/PRIVATE_NAME|private detail|network_error|заверш[её]н/)
    expect(instance.retry).not.toHaveBeenCalled()
    await cloud.dispose()
    wrapper.unmount()
  })

  it('summarizes incomplete work once and keeps details out of the active exchange', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    configureCloudSessionRuntimeFactoryForTests(runtime)
    const cloud = useCloudSessionStore(); cloud.initialize()
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    cloud.canRunCycle = false
    cloud.incompleteSync = true
    cloud.status = 'retryable_error'
    cloud.failedPhase = 'Тексты'
    cloud.notificationSyncError = true
    cloud.errorMessage = 'duplicate'
    cloud.preferenceState = 'error'
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    expect(wrapper.get('[role="status"]').text()).toBe('Часть изменений ещё не синхронизирована.')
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
    expect(wrapper.text().match(/Часть изменений ещё не синхронизирована/g)).toHaveLength(1)
    expect(wrapper.text()).not.toMatch(/Уведомления|Игровой прогресс|Выберите историю|выбранную историю|Технические сведения/)
    expect(wrapper.find('select, .cloud-sync-card__blockers').exists()).toBe(false)
    cloud.syncingAll = true
    await flushPromises()
    expect(wrapper.findAll('progress')).toHaveLength(1)
    expect(wrapper.text()).not.toMatch(/не синхронизирована|не удалось|ошибк|прогресс|уведомления|выберите историю/i)
    cloud.syncingAll = false
    cloud.blockedEventCodes = []
    cloud.blockedEvents = []
    cloud.incompleteSync = false
    cloud.errorMessage = null
    cloud.status = 'completed'
    await flushPromises()
    expect(wrapper.text()).toContain('Локальные изменения сохранены.')
    expect(wrapper.text()).not.toContain('Обмен изменениями завершён')
    cloud.preferenceState = 'idle'
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain('Обмен изменениями завершён. Не удалось обновить уведомления.')
    cloud.notificationSyncError = false
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toBe('Обмен изменениями завершён')
    wrapper.unmount()
  })

  it('keeps project controls available without per-resource conflict notices or version selectors', async () => {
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
    expect(wrapper.get('details').text()).not.toMatch(/Синхронизация истории прогресса|Синхронизация карт|Синхронизация документов|автоматически применит/)
    expect(wrapper.get('details').find('select').exists()).toBe(false)
    expect(wrapper.text()).not.toMatch(/Выберите историю|выберите версию|выберите результат/i)
    cloud.documentAuthority[PROJECT] = {owners:[{...owner, state:'blocked', blocker:'document_unsupported_extension'}]}
    await flushPromises()
    expect(wrapper.get('details').text()).not.toContain('Документ пока нельзя безопасно синхронизировать')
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
    const exchange = vi.spyOn(cloud, 'syncAll').mockResolvedValue()
    const toggle = () => wrapper.get<HTMLInputElement>('[data-testid=project-sync-toggle]')
    await toggle().trigger('click'); await flushPromises()
    expect(instance.preflightLocalProject).toHaveBeenCalledWith(PROJECT)
    expect(instance.bootstrapLocalProject).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Подтвердить первоначальное подключение')
    expect(wrapper.text()).toContain('тексты, заметки и прогресс')
    expect(exchange).not.toHaveBeenCalled()

    const confirm = wrapper.findAll('button').find(button => button.text().includes('Подтвердить первоначальное подключение'))
    await confirm!.trigger('click'); await flushPromises()
    expect(instance.bootstrapLocalProject).toHaveBeenCalledTimes(1)
    expect(exchange).toHaveBeenCalledOnce()
    expect(wrapper.get('[data-testid=sync-capacity]').text()).toContain('1 из 2')
    expect(toggle().element.checked).toBe(true)
    vi.mocked(instance.setProjectPaused).mockResolvedValueOnce({
      ...readyRegistry, local:[{...record,phase:'paused'}], readyForCycle:false, readyForNormalCycle:false,
    }).mockResolvedValueOnce(readyRegistry)
    await toggle().trigger('click'); await flushPromises()
    expect(instance.setProjectPaused).toHaveBeenCalledWith(PROJECT,true)
    expect(exchange).toHaveBeenCalledOnce()
    expect(toggle().element.checked).toBe(false)
    await toggle().trigger('click'); await flushPromises()
    expect(instance.setProjectPaused).toHaveBeenCalledWith(PROJECT,false)
    expect(exchange).toHaveBeenCalledTimes(2)
    expect(toggle().element.checked).toBe(true)
    expect(wrapper.text()).toContain('Обмен изменениями завершён')
    expect(wrapper.text()).toContain('Пауза действует только на выбранный проект')
    expect(wrapper.text()).not.toContain('Полностью синхронизировано')
    wrapper.unmount()
  })

  it('imports automatically on unlock and keeps the picker and confirmation closed during sync', async () => {
    const pinia = createPinia(); setActivePinia(pinia)
    const instance = runtime()
    const missing = {
      ...REGISTRY, readyForCycle: false, readyForNormalCycle: false, reasons: [`missing_local_binding:${PROJECT}`],
      remote: [{ project_id: PROJECT, bootstrap_id: TOKEN, origin_device_id: DEVICE, state: 'active' as const,
        initial_event_count: 0, initial_max_server_sequence: 0 }],
    }
    vi.mocked(instance.unlock).mockResolvedValue({ identity: {} as never, registry: missing })
    const imported = { project_id: PROJECT, account_id: 'account', device_id: DEVICE, bootstrap_id: TOKEN,
      mode: 'import_remote' as const, phase: 'ready' as const, remote_state: 'active' as const, initial_event_count: 0,
      initial_local_ordinal_hi: 0, remote_high_water: 0, initial_max_server_sequence: null, blocked_reason: null }
    const ready = { ...REGISTRY, remote: missing.remote, local: [imported] }
    vi.mocked(instance.reconcileProjects).mockResolvedValueOnce(missing).mockResolvedValue(ready)
    let finish!: () => void
    vi.mocked(instance.importRemoteProject).mockImplementation(async (_, __, report) => {
      report?.('pulling_remote_notes', { confirmed: 2, total: 5 })
      await new Promise<void>(resolve => { finish = resolve })
      configureCloudSessionProjectLoaderForTests(async () => [{ id: PROJECT, name: 'Book' }])
      return { project: imported, registry: ready, hasRemainingWork: false }
    })
    Object.assign(instance, {
      metadataTransportMode: async () => 3, declareMetadataReaderReady: vi.fn(),
      catalogAuthority: async () => ({ state: 'active' }), gameAuthority: async () => ({ owners: [{ state: 'active' }] }),
    })
    configureCloudSessionRuntimeFactoryForTests(() => instance)
    const cloud = useCloudSessionStore(); cloud.initialize()
    const wrapper = mount(CloudSyncSettingsCard, {
      global: { plugins: [pinia], stubs: { teleport: true, IonIcon: true, IonSpinner: true } },
    })
    await cloud.login('user', 'test')
    await cloud.unlock('key')
    await flushPromises()
    expect(instance.importRemoteProject).toHaveBeenCalledExactlyOnceWith(PROJECT, undefined, expect.any(Function))
    const status = wrapper.get('.cloud-sync-card__status')
    expect(status.text()).toContain('Подтверждено 2 из 5')
    expect(status.text()).toMatch(/40\s*%/)
    expect(status.text()).toContain('Применяем изменения.')
    expect(wrapper.get<HTMLDialogElement>('dialog.sync-selection').element.open).toBe(false)
    finish()
    await flushPromises()
    expect(cloud.status).toBe('completed')
    expect(status.find('progress').exists()).toBe(false)
    expect(wrapper.get<HTMLDialogElement>('dialog.sync-selection').element.open).toBe(false)
    await wrapper.findAll('button').find(button => button.text() === 'Синхронизировать')!.trigger('click')
    await flushPromises()
    expect(instance.retry).toHaveBeenCalledTimes(2)
    expect(cloud.projectBindingWarning).toBeNull()
    expect(wrapper.get<HTMLDialogElement>('dialog.sync-selection').element.open).toBe(false)
    expect(wrapper.find('form.cloud-sync-card__inline-form').exists()).toBe(false)
    expect(wrapper.text()).not.toContain(TOKEN)
    await cloud.dispose()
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
    await flushPromises()
    const startImport = wrapper.findAll('button').find(button => button.text().includes('Импортировать на это устройство'))
    expect(startImport).toBeDefined()
    await startImport!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Название для проекта без облачных настроек')
    expect(wrapper.get('form.cloud-sync-card__inline-form input').attributes('required')).toBeUndefined()
    expect(wrapper.text()).toContain('Введите название только при отсутствии этих настроек')
    expect(instance.importRemoteProject).not.toHaveBeenCalled()
    ;(instance.importRemoteProject as ReturnType<typeof vi.fn>).mockRejectedValue(new MetadataImportContinuationError(16))
    await wrapper.find('form.cloud-sync-card__inline-form').trigger('submit'); await flushPromises()
    expect(instance.importRemoteProject).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Проверенные страницы сохранены.')
    expect(wrapper.text()).not.toContain('Повторите импорт')
    expect(cloud.projects[0]?.status).toBe('import_available')
    expect(wrapper.findAll('button').some(button => button.text().includes('Импортировать на это устройство'))).toBe(true)
    wrapper.unmount()
  })
})

it('shows only overall progress during sync, and sends remember consent', async () => {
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
  expect(progress.text()).toContain('Синхронизация выполняется')
  expect(progress.text()).toMatch(/20\s*%/)
  expect(progress.text()).not.toMatch(/Роман|Карты|Цикл/)
  expect((progress.get('progress').element as HTMLProgressElement).value).toBe(5)
  cloud.syncProgress = { ...cloud.syncProgress, project:0, phase:'Уведомления' }
  await flushPromises()
  expect(progress.text()).not.toContain('Уведомления')
  wrapper.unmount()
})
