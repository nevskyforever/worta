import { computed, shallowRef } from 'vue'
import { version as webVersion } from '../../src-tauri/tauri.conf.json'
import { isSupportedLanguage } from '@/i18n/language'
import type { SupportedLanguage } from '@/types/api'
import type { RuntimePlatform } from '@/platform/runtime'
import catalog from './reportCatalog.json'

const ORIGIN = 'https://app.worta.ru'
const CONSENT_KEY = 'worta.diagnostics.consent'
export const consentRevision = 'diagnostics-2026-12-30.4'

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
    if (saved && Object.keys(saved).length === 4 && saved.revision === consentRevision && saved.granted === true && isSupportedLanguage(saved.language)
      && typeof saved.acceptedAt === 'string' && new Date(saved.acceptedAt).toISOString() === saved.acceptedAt) return value
  } catch { /* Corrupt or inaccessible preferences must never enable reporting. */ }
}

const pending = new Set<number>()
const active = new Set<AbortController>()
const recent = new Map<string, number>()
let reported = new WeakSet<object>()

function cancelDelivery() {
  for (const timer of pending) window.clearTimeout(timer)
  pending.clear()
  for (const controller of active) controller.abort()
}

function applyConsent(saved?: string) {
  if (receipt.value?.serialized === saved) return
  receipt.value = saved ? { serialized: saved } : undefined
  cancelDelivery()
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
  window.removeEventListener('pagehide', cancelDelivery)
  window.removeEventListener('offline', cancelDelivery)
  if (target.value) {
    window.addEventListener('storage', storageChanged)
    window.addEventListener('pagehide', cancelDelivery)
    window.addEventListener('offline', cancelDelivery)
  }
  applyConsent(target.value && readConsent())
}

export function setReportConsent(granted: boolean, language: SupportedLanguage): boolean {
  if (granted) {
    if (!target.value || !isSupportedLanguage(language)) return false
    const saved = JSON.stringify({ revision: consentRevision, granted, language, acceptedAt: new Date().toISOString() })
    try {
      window.localStorage.setItem(CONSENT_KEY, saved)
      if (readConsent() !== saved) throw new Error('Unconfirmed local preference')
      applyConsent(saved)
      return true
    } catch { /* No verified receipt. Stop reporting and clear any partial write. */ }
  }
  // Stop immediately, even when removing the stored choice fails.
  applyConsent()
  try {
    window.localStorage.removeItem(CONSENT_KEY)
    if (window.localStorage.getItem(CONSENT_KEY) === null) return !granted
  } catch { /* Try to invalidate a stale grant before reporting the storage failure. */ }
  try { window.localStorage.setItem(CONSENT_KEY, 'false') } catch { /* The UI reports the failure. */ }
  return false
}

// Expected user decisions, auth boundaries, conflicts and cancellations are not malfunctions.
const expected = new Set([
  'AbortError', 'StaleAuthContextError', 'KeyNotProvisionedError', 'CloudProjectBootstrapBlockedError',
  'Validation', 'NotFound', 'PrerequisiteMissing', 'key_locked', 'logged_out', 'server_changed',
  'workspace_snapshot_changed', 'catalog_snapshot_changed', 'document_stale_heads', 'document_conflict',
  'progress_expected_head_stale', 'map_combined_stale_heads', 'external_authority_pending',
  'request_validation', 'cloud_storage_quota_exceeded', 'writer_busy', 'document_resource_limit',
])
function errorCode(cause: unknown, terminal: boolean): string | undefined {
  const value = cause && typeof cause === 'object' ? cause as { name?: unknown; code?: unknown; status?: unknown } : {}
  const name = typeof value.name === 'string' ? value.name : ''
  // Some native commands reject with a bare code. Never use a substring, stack or custom message.
  const code = typeof value.code === 'string' ? value.code
    : typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : ''
  // Only an explicit unresolved conflict after reconciliation is a malfunction.
  if (expected.has(name) || (expected.has(code) && !(terminal && code === 'document_conflict'))) return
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
      // An empty referrer strips Referer. The no-referrer *policy* would also turn
      // Origin into "null" on same-origin POSTs, which the intake correctly rejects.
      method: 'POST', credentials: 'omit', redirect: 'error', referrer: '', referrerPolicy: 'strict-origin',
      cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal,
    })
  } finally {
    clearTimeout(timeout)
    active.delete(controller)
  }
}

// Keep only the allowlisted payload and local receipt while waiting. Varying the delay
// reduces direct timing correlation with an account request. Never replay a suspended tab.
function schedule(body: string, accepted: Receipt, created: number) {
  const timer = window.setTimeout(() => {
    pending.delete(timer)
    if (performance.now() - created < 60_000) void send(body, accepted).catch(() => undefined)
  }, 10_000 + Math.random() * 20_000)
  pending.add(timer)
}

export function reportFailure(location: string, subsystem: string, operation: string, cause: unknown,
  terminal = false, originalCause: unknown = cause): void {
  const accepted = receipt.value
  const build = target.value
  if (!accepted || !build || !catalog.location.includes(location) || !catalog.operation.includes(operation)
    || !catalog.subsystem.includes(subsystem)) return
  try {
    if (navigator.onLine === false || pending.size + active.size >= 8) return
    if (originalCause && typeof originalCause === 'object' && reported.has(originalCause)) return
    const error = errorCode(cause, terminal)
    if (!error) return
    if (originalCause && typeof originalCause === 'object') reported.add(originalCause)
    const now = performance.now()
    for (const [key, at] of recent) if (now - at >= 60_000) recent.delete(key)
    if (recent.size >= 8) return
    const key = location + '/' + subsystem + '/' + operation + '/' + error
    if (recent.has(key)) return
    const body = JSON.stringify({ version: build.version, platform: build.platform, subsystem, operation, location, error })
    if (body.length > 1024) return
    recent.set(key, now)
    // Only the six allowlisted fields cross the scheduling boundary. No offline queue or journal scans.
    schedule(body, accepted, now)
  } catch { /* A third-party rejection may even have throwing getters. Never replace the original error. */ }
}

// Do not retrospectively report a command started without consent or before a revocation.
export function reporterAtStart() {
  const accepted = receipt.value
  return (location: string, subsystem: string, operation: string, cause: unknown) => {
    if (accepted && receipt.value === accepted) reportFailure(location, subsystem, operation, cause)
  }
}

/** Observe a terminal rejection only. Never inspect the input, fulfillment value or request headers. */
export function observeFailure<T>(location: string, subsystem: string, operation: string, work: Promise<T>): Promise<T> {
  if (!receipt.value) return work
  const report = reporterAtStart()
  return work.catch(error => {
    report(location, subsystem, operation, error)
    throw error
  })
}
