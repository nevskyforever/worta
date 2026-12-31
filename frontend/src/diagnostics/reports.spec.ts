// @vitest-environment-options {"url":"https://app.worta.ru/"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { invoke } from '@tauri-apps/api/core'
import { ApiError } from '@/api/client'
import { gameApi } from '@/api/game'
import { integrationsApi } from '@/api/integrations'
import * as runtime from '@/platform/runtime'
import { SQLiteNotesRepository } from '@/infrastructure/sqlite/notesRepository'
import { TauriProgressRepository } from '@/infrastructure/tauri/progressRepository'
import { useLocaleStore } from '@/stores/locale'
import DiagnosticsCard from '@/components/settings/DiagnosticsCard.vue'
import { version } from '../../src-tauri/tauri.conf.json'
import syncCycle from '@/cloud/noteSyncV3Cycle.ts?raw'
import { BrowserDiagnostics } from './browser'
import { applicationFailure, Diagnostics, setWebJournalProvider } from './service'
import { operations, safeCodes, subsystems } from './events'
import { consentCopy } from './consentCopy'
import catalog from './reportCatalog.json'
import {
  consentRevision, initializeErrorReports, observeFailure, reportConsent, reportFailure, reportsAvailable, setReportConsent,
} from './reports'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const KEY = 'worta.diagnostics.consent'
const PRIVATE = 'private-path-title@example.com'
const send = vi.fn<typeof fetch>()
function web() { initializeErrorReports('web') }
function desktop(arch = 'aarch64', ua = 'Macintosh', overrides: NFProgressRuntimeBridge = {}) {
  window.__TAURI_INTERNALS__ = {}
  window.__NFPROGRESS_RUNTIME__ = { version: '6.1.1', testProfile: false, development: false, architecture: arch, ...overrides }
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  initializeErrorReports('tauri')
}
function fail(cause: unknown = new TypeError(PRIVATE)) {
  reportFailure('vue_handler', 'application', 'load', cause)
}
function payload(i = 0) { return JSON.parse(String(send.mock.calls[i]?.[1]?.body)) }
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('PROD', true)
  vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
  vi.stubGlobal('fetch', send.mockReset().mockResolvedValue(new Response(null, {status: 204})))
  vi.mocked(invoke).mockReset()
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  })
})
afterEach(() => {
  setWebJournalProvider(() => undefined)
  initializeErrorReports('ios')
  delete window.__TAURI_INTERNALS__
  delete window.__NFPROGRESS_RUNTIME__
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('optional diagnostic reports', () => {
  it('covers every named sync and upload stage with compact ASCII codes', () => {
    const stages = Array.from(syncCycle.matchAll(/\b(?:stage|upload)\('([a-z0-9_]+)'/g), match => 'v3_' + match[1])
    expect(new Set(catalog.location.filter(name => name.startsWith('v3_')))).toEqual(new Set(stages))
    expect(safeCodes).toEqual(expect.arrayContaining(stages))
    expect(operations).toEqual(expect.arrayContaining(catalog.operation))
    expect(subsystems).toEqual(expect.arrayContaining(catalog.subsystem))
    expect(safeCodes).toEqual(expect.arrayContaining(catalog.error))
    for (const list of Object.values(catalog)) {
      expect(list.length).toBe(new Set(list).size)
      expect(list.every(value => /^[a-zA-Z0-9_.-]{1,96}$/.test(value))).toBe(true)
    }
  })

  it('requires an enabled release at the production origin and the exact local opt-in revision', async () => {
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '')
    web()
    expect(reportsAvailable.value).toBe(false)
    expect(setReportConsent(true, 'ru')).toBe(false)
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
    vi.stubEnv('PROD', false)
    web()
    expect(reportsAvailable.value).toBe(false)
    vi.stubEnv('PROD', true)
    web()
    expect(reportsAvailable.value).toBe(true)
    const work = Promise.resolve(1)
    expect(observeFailure('web_catalog', 'projects', 'load', work)).toBe(work)
    fail()
    expect(vi.getTimerCount()).toBe(0)
    expect(setReportConsent(true, 'ru')).toBe(true)
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual({
      revision: consentRevision, granted: true, language: 'ru', acceptedAt: new Date().toISOString(),
    })
    web()
    expect(reportConsent.value).toBe(true)
    const valid = JSON.parse(window.localStorage.getItem(KEY)!)
    for (const corrupt of [JSON.stringify({ ...valid, revision: 'diagnostics-1' }),
      JSON.stringify({ ...valid, user: 'extra' }), 'true', '{}', 'malformed', '{"granted":true,"revision":"old"}']) {
      window.localStorage.setItem(KEY, corrupt)
      web()
      expect(reportConsent.value).toBe(false)
      fail()
    }
    await vi.runAllTimersAsync()
    expect(send).not.toHaveBeenCalled()
  })

  it('excludes development, test profiles, malformed versions and other platforms', () => {
    for (const overrides of [{ development: true }, { testProfile: true }, { version: PRIVATE }, { version: '06.0.10' }]) {
      desktop('aarch64', 'Macintosh', overrides)
      expect(reportsAvailable.value).toBe(false)
    }
    desktop('x86_64', 'Linux')
    expect(reportsAvailable.value).toBe(false)
    initializeErrorReports('android')
    expect(reportsAvailable.value).toBe(false)
    vi.stubGlobal('window', { location: { origin: 'https://test.worta.ru' }, removeEventListener: vi.fn(), addEventListener: vi.fn() })
    web()
    expect(reportsAvailable.value).toBe(false)
  })

  it.each([
    ['x86_64', 'Windows NT', 'windows'], ['x86_64', 'Macintosh', 'macos-x64'], ['aarch64', 'Macintosh', 'macos-arm64'],
  ])('reports only fixed native metadata for %s / %s', async (arch, ua, platform) => {
    desktop(arch, ua)
    expect(setReportConsent(true, 'en')).toBe(true)
    const error = { code: 'Database', message: PRIVATE, stack: PRIVATE }
    vi.mocked(invoke).mockRejectedValueOnce(error).mockRejectedValueOnce(PRIVATE)
    await expect(new SQLiteNotesRepository().update({ projectId: PRIVATE }, PRIVATE, { title: PRIVATE })).rejects.toBe(error)
    await expect(new TauriProgressRepository().add({ projectId: PRIVATE, newTotal: 101, kind: 'manual' })).rejects.toBe(PRIVATE)
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(2)
    const packets = [payload(), payload(1)]
    expect(packets).toContainEqual({ version: '6.1.1', platform, subsystem: 'notes', operation: 'update',
      location: 'desktop_notes', error: 'Database' })
    expect(packets).toContainEqual(expect.objectContaining({ location: 'desktop_progress', error: 'unknown_error' }))
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('observes ordinary game and file commands while excluding developer actions and test profiles', async () => {
    desktop()
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    setReportConsent(true, 'ru')
    const calls = [
      () => gameApi.state(), () => gameApi.markNotificationRead(PRIVATE),
      () => integrationsApi.getSync(PRIVATE), () => integrationsApi.removeSync(PRIVATE),
      () => gameApi.developerRestoreStreak({ type: 'global' }), () => gameApi.takeProfileTransferResult(),
    ]
    for (const [index, call] of calls.entries()) {
      const error = index < 4 ? new TypeError(PRIVATE) : new RangeError(PRIVATE)
      vi.mocked(invoke).mockRejectedValueOnce(error)
      await expect(call()).rejects.toBe(error)
    }
    await vi.runAllTimersAsync()
    const packets = send.mock.calls.map((_, i) => payload(i))
    expect(packets).toHaveLength(4)
    expect(packets.every(row => row.error === 'TypeError')).toBe(true)
    expect(packets.map(row => row.operation).sort()).toEqual(['documents_sync', 'load', 'load', 'save'])
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('covers manual document failures without exposing paths, filenames, content or native messages', async () => {
    desktop()
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    setReportConsent(true, 'ru')
    const file = Object.assign(new File([PRIVATE], PRIVATE + '.docx'), { arrayBuffer: async () => new ArrayBuffer(3) })
    const operations = [
      [() => integrationsApi.runSync(PRIVATE), 'desktop_sync', 'documents_sync'],
      [() => integrationsApi.confirmSync(PRIVATE), 'desktop_sync', 'progress_writer'],
      [() => integrationsApi.runProjectSyncs(PRIVATE), 'desktop_word', 'documents_sync'],
      [() => integrationsApi.inspectScrivener(PRIVATE), 'desktop_sync', 'load'],
      [() => integrationsApi.countWord(file), 'desktop_word', 'load'],
      [() => integrationsApi.importWord(PRIVATE, file), 'desktop_word', 'project_import'],
    ] as const
    for (const [run] of operations) {
      const error = new TypeError(PRIVATE)
      vi.mocked(invoke).mockRejectedValueOnce(error)
      await expect(run()).rejects.toBe(error)
    }
    vi.mocked(invoke).mockRejectedValueOnce('sync_failed')
    await expect(integrationsApi.runSync(PRIVATE)).rejects.toBe('sync_failed')
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(operations.length + 1)
    const packets = send.mock.calls.map((_, i) => payload(i))
    for (const [, location, operation] of operations) {
      expect(packets).toContainEqual(expect.objectContaining({ location, operation, subsystem: 'documents', error: 'TypeError' }))
    }
    expect(packets).toContainEqual(expect.objectContaining({ location: 'desktop_sync', error: 'sync_failed' }))
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('sends one unresolved conflict, omits recovered conflicts and deduplicates wrapped exceptions', async () => {
    web()
    setReportConsent(true, 'ru')
    const port = new BrowserDiagnostics()
    const journal = new Diagnostics(port)
    const conflict = new TypeError(PRIVATE)
    const operation = journal.run('notes', 'save', async id => {
      journal.record('sync', 'retry', 'retrying', id, { http_status: 409 })
      journal.failure('sync', 'conflict_resolution', 'sync_unresolved_conflict', id, { conflicts: 1, title: PRIVATE }, 'web_workspace', conflict)
      throw conflict
    }, undefined, 'web_material')
    await expect(operation).rejects.toBe(conflict)
    fail(conflict)
    const another = journal.record('sync', 'retry', 'retrying')
    journal.record('sync', 'retry', 'recovered', another)
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledOnce()
    expect(payload()).toEqual({ version, platform: 'web', subsystem: 'sync', operation: 'conflict_resolution',
      location: 'web_workspace', error: 'sync_unresolved_conflict' })
    const records = await port.text(false)
    expect(records.match(/"code":"failed"/g)).toHaveLength(1)
    expect(records).not.toContain(PRIVATE)
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('only reports an explicit terminal document conflict and exact safe technical codes', async () => {
    desktop()
    setReportConsent(true, 'ru')
    const journal = new Diagnostics(new BrowserDiagnostics())
    const conflict = new Error('document_conflict')
    reportFailure('desktop_editor', 'documents', 'save', conflict)
    expect(vi.getTimerCount()).toBe(0)
    journal.failure('documents', 'save', conflict, undefined, {}, 'desktop_editor')
    journal.failure('documents', 'documents_sync', 'external_source_missing', undefined, {}, 'desktop_word')
    journal.failure('documents', 'documents_sync', 'external_proposal', undefined, {}, 'desktop_word')
    await vi.runAllTimersAsync()
    expect(send.mock.calls.map((_, i) => payload(i).error).sort()).toEqual(['document_conflict', 'external_proposal', 'external_source_missing'])
  })

  it('never sends failures of operations started before consent or across revocation', async () => {
    web()
    const journal = new Diagnostics(new BrowserDiagnostics())
    const first = journal.observe('web_project_write', 'projects', 'update', Promise.reject(new TypeError(PRIVATE)))
    setReportConsent(true, 'en')
    const second = journal.run('notes', 'save', async () => { throw new Error(PRIVATE) }, undefined, 'web_material')
    setReportConsent(false, 'en')
    setReportConsent(true, 'en')
    await Promise.allSettled([first, second])
    await vi.runAllTimersAsync()
    expect(send).not.toHaveBeenCalled()
    expect((await journal.stats()).count).toBe(4)
  })

  it('uses only the current unlocked Web journal for global errors and deduplicates rethrows', async () => {
    web()
    setReportConsent(true, 'en')
    const first = new Diagnostics(new BrowserDiagnostics())
    const second = new Diagnostics(new BrowserDiagnostics())
    let active: Diagnostics | undefined = first
    setWebJournalProvider(() => active)
    const thrown = new TypeError(PRIVATE)
    applicationFailure('vue_handler', thrown)
    applicationFailure('window_error', thrown)
    active = undefined
    applicationFailure('unhandled_rejection', new DOMException(PRIVATE, 'AbortError'))
    active = second
    applicationFailure('route_load', new ReferenceError(PRIVATE))
    expect((await first.stats()).count).toBe(1)
    expect((await second.stats()).count).toBe(1)
    await vi.runAllTimersAsync()
    expect(send.mock.calls.map((_, i) => payload(i).location).sort()).toEqual(['route_load', 'vue_handler'])
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('ignores expected file rejections, partial batches and the separately observed global sync', async () => {
    desktop()
    vi.spyOn(runtime, 'currentPlatform').mockReturnValue('tauri')
    setReportConsent(true, 'ru')
    for (const error of ['sync_source_missing', 'sync_source_stale', 'external_reattach_required',
      'Документ ' + PRIVATE + ' не найден.', new DOMException(PRIVATE, 'NotReadableError'), new ApiError(409, PRIVATE, PRIVATE)]) {
      vi.mocked(invoke).mockRejectedValueOnce(error)
      await expect(integrationsApi.runSync(PRIVATE)).rejects.toBe(error)
    }
    const partial = { checked: 1, failed: 1, items: [{ ok: false, error: { code: 'sync_failed', message: PRIVATE } }] }
    vi.mocked(invoke).mockResolvedValueOnce(partial).mockRejectedValueOnce('sync_failed')
    await expect(integrationsApi.runProjectSyncs(PRIVATE)).resolves.toBe(partial)
    await expect(integrationsApi.runAllSync()).rejects.toBe('sync_failed')
    await vi.runAllTimersAsync()
    expect(send).not.toHaveBeenCalled()
  })

  it('sends only catalog fields from a new terminal failure and omits credentials, retries and referrals', async () => {
    web()
    const journal = new Diagnostics(new BrowserDiagnostics())
    journal.record('documents', 'save', 'failed', undefined, { error_code: 'Database' }, 'error')
    await journal.flush()
    expect(setReportConsent(true, 'en')).toBe(true)
    const failSave = new ApiError(503, PRIVATE, PRIVATE, { password: PRIVATE })
    const run = (cause: unknown) => journal.run('documents', 'document_writer', async () => { throw cause }, undefined, 'web_material')
    await expect(run(failSave)).rejects.toBe(failSave)
    fail(failSave)
    await expect(run(new ApiError(409, PRIVATE, PRIVATE))).rejects.toBeInstanceOf(ApiError)
    await expect(run(new DOMException(PRIVATE, 'AbortError'))).rejects.toBeInstanceOf(DOMException)
    fail({ get code() { throw new Error(PRIVATE) } })
    for (const field of ['location', 'subsystem', 'operation']) {
      const bad = { location: 'vue_handler', subsystem: 'application', operation: 'load', [field]: PRIVATE }
      reportFailure(bad.location, bad.subsystem, bad.operation, new Error(PRIVATE))
    }
    for (const value of ['Validation', 'server_changed', 'document_stale_heads', 'external_authority_pending']) fail({ code: value })
    await journal.flush()
    await journal.clear()
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledExactlyOnceWith('https://app.worta.ru/diagnostics/v1/report', expect.objectContaining({
      credentials: 'omit', referrer: '', referrerPolicy: 'strict-origin', redirect: 'error', method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
    }))
    const [url, options] = send.mock.calls[0]!
    const request = new Request(url, options)
    expect(request.referrer).toBe('')
    expect(request.credentials).toBe('omit')
    expect(request.headers.has('authorization')).toBe(false)
    expect(payload()).toEqual({ version, platform: 'web', subsystem: 'documents', operation: 'document_writer',
      location: 'web_material', error: 'http_5xx' })
    expect(JSON.stringify(send.mock.calls)).not.toContain(PRIVATE)
  })

  it('never sends successes, replays offline errors or retries failed submissions, and bounds bursts', async () => {
    web()
    setReportConsent(true, 'de')
    send.mockRejectedValue(new Error(PRIVATE))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    fail()
    await vi.runAllTimersAsync()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(send).not.toHaveBeenCalled()
    await expect(observeFailure('web_catalog', 'projects', 'load', Promise.resolve(PRIVATE))).resolves.toBe(PRIVATE)
    for (let i = 0; i < 10_000; i++) fail('Database')
    expect(vi.getTimerCount()).toBe(1)
    for (const code of catalog.error) fail(code)
    expect(vi.getTimerCount()).toBe(8)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(send).toHaveBeenCalledTimes(8)
    fail('Database')
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(9)
  })

  it('delays delivery, rechecks permission, and forgets failures on page exit or disconnection', async () => {
    web()
    setReportConsent(true, 'de')
    fail('Database')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20_001)
    expect(send).toHaveBeenCalledTimes(1)
    for (const type of ['pagehide', 'offline']) {
      await vi.advanceTimersByTimeAsync(60_000)
      fail()
      expect(vi.getTimerCount()).toBe(1)
      window.dispatchEvent(new Event(type))
      expect(vi.getTimerCount()).toBe(0)
    }
    await vi.advanceTimersByTimeAsync(60_000)
    fail()
    window.localStorage.removeItem(KEY) // Another tab, before its storage event arrives.
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('drops pending reports and aborts in-flight requests on local and cross-tab withdrawal', async () => {
    web()
    setReportConsent(true, 'fr')
    fail()
    expect(setReportConsent(false, 'fr')).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    setReportConsent(true, 'fr')
    await vi.runAllTimersAsync()
    expect(send).not.toHaveBeenCalled()
    send.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')))
    }))
    fail()
    await vi.advanceTimersToNextTimerAsync()
    const signal = send.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    window.localStorage.removeItem(KEY)
    window.dispatchEvent(new StorageEvent('storage', { key: KEY }))
    expect(signal?.aborted).toBe(true)
    expect(reportConsent.value).toBe(false)
    fail()
    await vi.runAllTimersAsync()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('shows an independent choice in settings, switches copy and stops immediately without storage', async () => {
    web()
    const pinia = createPinia()
    const locale = useLocaleStore(pinia)
    locale.language = 'ru'
    const card = mount(DiagnosticsCard, { props: { journal: new Diagnostics(new BrowserDiagnostics()) }, global: { plugins: [pinia] } })
    const click = async (label: string) => card.findAll('.report-actions button').find(button => button.text() === label)!.trigger('click')
    expect(card.text()).toContain(consentCopy.ru.off)
    await click(consentCopy.ru.review)
    expect(card.text()).toContain(consentCopy.ru.consent)
    expect(reportConsent.value).toBe(false)
    await click(consentCopy.ru.decline)
    expect(window.localStorage.getItem(KEY)).toBeNull()
    await click(consentCopy.ru.review)
    await click(consentCopy.ru.grant)
    expect(card.text()).toContain(consentCopy.ru.on)
    for (const language of Object.keys(consentCopy) as (keyof typeof consentCopy)[]) {
      locale.language = language
      await card.vm.$nextTick()
      expect(card.text()).toContain(consentCopy[language].withdraw)
      expect(consentCopy[language].handling).toContain('contact@worta.ru')
    }
    vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => { throw new Error(PRIVATE) })
    await click(consentCopy.pt_BR.withdraw)
    expect(card.get('[role="alert"]').text()).toBe(consentCopy.pt_BR.failed)
    expect(reportConsent.value).toBe(false)
    fail()
    await vi.runAllTimersAsync()
    expect(send).not.toHaveBeenCalled()
    web()
    expect(reportConsent.value).toBe(false)
    card.unmount()
  })
})
