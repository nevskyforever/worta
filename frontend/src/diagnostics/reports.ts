import { computed, shallowRef } from 'vue'
import { version as webVersion } from '../../src-tauri/tauri.conf.json'
import { isSupportedLanguage } from '@/i18n/language'
import type { SupportedLanguage } from '@/types/api'
import type { RuntimePlatform } from '@/platform/runtime'
import catalog from './reportCatalog.json'

const ORIGIN = 'https://app.worta.ru'
const CONSENT_KEY = 'worta.diagnostics.consent'
export const consentRevision = 'diagnostics-1'

interface Target { platform: string; version: string }
interface Receipt { serialized: string }
const target = shallowRef<Target>()
const receipt = shallowRef<Receipt>()
export const reportsAvailable = computed(() => Boolean(target.value))
export const reportConsent = computed(() => Boolean(receipt.value))

// A shared browser/webview preference only. No account ID, cross-device sync or event history.
function readConsent(): string | undefined {
  try {
    const value = window.localStorage.getItem(CONSENT_KEY)
    if (!value || value.length > 200) return
    const saved = JSON.parse(value)
    if (saved.revision === consentRevision && saved.granted === true && isSupportedLanguage(saved.language)
      && typeof saved.acceptedAt === 'string' && new Date(saved.acceptedAt).toISOString() === saved.acceptedAt) return value
  } catch { /* Corrupt or inaccessible preferences must never enable reporting. */ }
}

const active = new Set<AbortController>()
const recent = new Map<string, number>()
let reported = new WeakSet<object>()

function applyConsent(saved?: string) {
  if (receipt.value?.serialized === saved) return
  receipt.value = saved ? { serialized: saved } : undefined
  for (const controller of active) controller.abort()
  recent.clear()
  reported = new WeakSet()
}

function storageChanged(event: StorageEvent) {
  if (event.key === null || event.key === CONSENT_KEY) applyConsent(readConsent())
}

function releaseTarget(platform: RuntimePlatform): Target | undefined {
  if (!import.meta.env.PROD || import.meta.env.VITE_WORTA_ERROR_REPORTS !== '1') return
  if (platform === 'web' && window.location.origin === ORIGIN && !window.__TAURI_INTERNALS__) {
    return { platform: 'web', version: webVersion }
  }
  const info = window.__NFPROGRESS_RUNTIME__
  if (platform !== 'tauri' || !window.__TAURI_INTERNALS__ || info?.development !== false
    || info.testProfile !== false || !info.version) return
  // Use only the platform family, never the UA or a browser/device fingerprint.
  if (/Windows/i.test(navigator.userAgent)) return { platform: 'windows', version: info.version }
  if (/Macintosh|Mac OS X/i.test(navigator.userAgent) && ['aarch64', 'x86_64'].includes(info.architecture ?? '')) {
    return { platform: info.architecture === 'aarch64' ? 'macos-arm64' : 'macos-x64', version: info.version }
  }
}

export function initializeErrorReports(platform: RuntimePlatform) {
  const build = releaseTarget(platform)
  target.value = build && /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/.test(build.version)
    && catalog.platform.includes(build.platform) ? build : undefined
  window.removeEventListener('storage', storageChanged)
  if (target.value) window.addEventListener('storage', storageChanged)
  applyConsent(target.value && readConsent())
}

export function setReportConsent(granted: boolean, language: SupportedLanguage): boolean {
  if (granted && !target.value) return false
  // Stop immediately, even when removing the stored choice fails.
  if (!granted) applyConsent()
  try {
    if (granted) {
      window.localStorage.setItem(CONSENT_KEY, JSON.stringify({
        revision: consentRevision, granted, language, acceptedAt: new Date().toISOString(),
      }))
    } else window.localStorage.removeItem(CONSENT_KEY)
    if (granted) applyConsent(readConsent())
    return Boolean(receipt.value) === granted
  } catch { return false }
}

// Expected user decisions, auth boundaries, conflicts and cancellations are not malfunctions.
const expected = new Set([
  'AbortError', 'StaleAuthContextError', 'KeyNotProvisionedError', 'CloudProjectBootstrapBlockedError',
  'Validation', 'NotFound', 'PrerequisiteMissing', 'key_locked', 'logged_out', 'server_changed',
  'workspace_snapshot_changed', 'catalog_snapshot_changed', 'document_stale_heads', 'document_conflict',
  'progress_expected_head_stale', 'map_combined_stale_heads', 'external_authority_pending',
  'request_validation', 'cloud_storage_quota_exceeded', 'writer_busy', 'document_resource_limit',
])
function errorCode(cause: unknown): string | undefined {
  const value = cause && typeof cause === 'object' ? cause as { name?: unknown; code?: unknown; status?: unknown } : {}
  const name = typeof value.name === 'string' ? value.name : ''
  // Some native commands reject with a bare code. Never use a substring, stack or custom message.
  const code = typeof value.code === 'string' ? value.code
    : typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : ''
  if (expected.has(name) || expected.has(code)) return
  if (name === 'ApiError' && typeof value.status === 'number') {
    if (value.status >= 400 && value.status < 500) return
    if (value.status >= 500) return 'http_5xx'
  }
  return catalog.error.includes(code) ? code : catalog.error.includes(name) ? name : 'unknown_error'
}

async function send(body: string, accepted: Receipt) {
  if (receipt.value !== accepted || readConsent() !== accepted.serialized || navigator.onLine === false) return
  const controller = new AbortController()
  active.add(controller)
  const timeout = setTimeout(() => controller.abort(), 3000)
  try {
    // Separate from the authenticated API client. Never retry or read the response body.
    await fetch(ORIGIN + '/diagnostics/v1/report', {
      method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal,
    })
  } finally {
    clearTimeout(timeout)
    active.delete(controller)
  }
}

export function reportFailure(location: string, subsystem: string, operation: string, cause: unknown): void {
  const accepted = receipt.value
  const build = target.value
  if (!accepted || !build || !catalog.location.includes(location) || !catalog.operation.includes(operation)
    || !catalog.subsystem.includes(subsystem)) return
  try {
    if (cause && typeof cause === 'object') {
      if (reported.has(cause)) return
      reported.add(cause)
    }
    const error = errorCode(cause)
    if (!error) return
    const now = performance.now()
    for (const [key, at] of recent) if (now - at >= 60_000) recent.delete(key)
    if (recent.size >= 8) return
    const key = location + '/' + subsystem + '/' + operation + '/' + error
    if (recent.has(key)) return
    const body = JSON.stringify({ version: build.version, platform: build.platform, subsystem, operation, location, error })
    if (body.length > 1024) return
    recent.set(key, now)
    // Only the six allowlisted fields cross the scheduling boundary. No offline queue or journal scans.
    setTimeout(() => { void send(body, accepted).catch(() => undefined) }, 0)
  } catch { /* A third-party rejection may even have throwing getters. Never replace the original error. */ }
}

/** Observe a terminal rejection only. Never inspect the input, fulfillment value or request headers. */
export function observeFailure<T>(location: string, subsystem: string, operation: string, work: Promise<T>): Promise<T> {
  const accepted = receipt.value
  if (!accepted) return work
  return work.catch(error => {
    if (receipt.value === accepted) reportFailure(location, subsystem, operation, error)
    throw error
  })
}
