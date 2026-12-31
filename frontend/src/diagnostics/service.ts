import { currentPlatform, requireDesktopRuntime } from '@/platform/runtime'
import { correlationId, sanitizeContext, safeError, type DiagnosticEvent, type Operation, type Subsystem } from './events'
import { reportFailure, reporterAtStart } from './reports'

// Only instrument known operation boundaries. The support journal itself never leaves the device.
const desktopLocations: Partial<Record<Subsystem, string>> = {
  projects: 'desktop_projects', stages: 'desktop_stages', documents: 'desktop_word', migrations: 'desktop_migration',
  sync: 'desktop_sync', game: 'desktop_game', notes: 'desktop_notes', maps: 'desktop_maps', settings: 'desktop_settings',
}
function desktopLocation(subsystem: Subsystem, operation: Operation) {
  if (operation === 'sync_cycle') return 'desktop_sync_cycle'
  if (operation === 'sync_phase') return 'desktop_sync_phase'
  return desktopLocations[subsystem]
}
export interface DiagnosticStats { count: number; bytes: number; last_event_at: string | null; write_failed?: boolean }
export interface DiagnosticAdapter {
  append(events: DiagnosticEvent[]): Promise<void>; stats(): Promise<DiagnosticStats>
  text(copy: boolean): Promise<string>; clear(): Promise<void>; export(): Promise<boolean>; copy(text: string): Promise<void>
}
const desktop: DiagnosticAdapter = {
  async append(events) { requireDesktopRuntime(); const { invoke } = await import('@tauri-apps/api/core'); await invoke('append_diagnostics', { events }) },
  async stats() { requireDesktopRuntime(); const { invoke } = await import('@tauri-apps/api/core'); return invoke('diagnostic_stats') },
  async text(copy) { requireDesktopRuntime(); const { invoke } = await import('@tauri-apps/api/core'); return invoke('diagnostic_text', { copy }) },
  async clear() { requireDesktopRuntime(); const { invoke } = await import('@tauri-apps/api/core'); await invoke('clear_diagnostics') },
  async export() {
    requireDesktopRuntime()
    const { save } = await import('@tauri-apps/plugin-dialog')
    const path = await save({ defaultPath: 'worta-diagnostics.jsonl', filters: [{ name: 'JSONL', extensions: ['jsonl'] }] })
    if (!path) return false
    const { invoke } = await import('@tauri-apps/api/core'); await invoke('export_diagnostics', { path }); return true
  },
  async copy(text) { requireDesktopRuntime(); const { writeText } = await import('@tauri-apps/plugin-clipboard-manager'); await writeText(text) },
}
export class Diagnostics {
  private writeFailed = false
  private queue: DiagnosticEvent[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private flight?: Promise<void>
  private readonly failures = new WeakMap<object, string>()
  constructor(private readonly adapter: DiagnosticAdapter, private readonly enabled = () => true) {}
  record(subsystem: Subsystem, operation: Operation, code: DiagnosticEvent['code'], correlation = correlationId(), context: unknown = {}, severity: DiagnosticEvent['severity'] = 'info'): string {
    try {
      if (!correlation || !this.enabled() || severity === 'debug') return correlation
      this.queue.push({ schema_version: 1, timestamp: new Date().toISOString(), severity, subsystem, operation, code, correlation_id: correlation, context: sanitizeContext(context) })
      if (this.queue.length > 64) this.queue.shift()
      if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush() }, 150)
    } catch { this.writeFailed = true }
    return correlation
  }
  async flush(): Promise<void> {
    clearTimeout(this.timer); this.timer = undefined
    // Keep at most one batch in flight and one bounded queue even if storage stalls.
    if (!this.flight && this.queue.length) this.flight = Promise.resolve().then(() => this.drain())
    await this.flight
  }
  private async drain() {
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0)
        try { await this.adapter.append(batch); this.writeFailed = false }
        catch { this.writeFailed = true }
      }
    } finally { this.flight = undefined }
  }
  /** Explicit terminal outcome, including a blocker returned in an otherwise fulfilled result. */
  failure(subsystem: Subsystem, operation: Operation, cause: unknown, correlation?: string, context?: unknown, location?: string,
    originalCause: unknown = cause): string {
    return this.failed(subsystem, operation, cause, correlation, context, location,
      (site, area, action, error) => reportFailure(site, area, action, error, true, originalCause), originalCause)
  }
  private failed(subsystem: Subsystem, operation: Operation, cause: unknown, correlation: string | undefined,
    context: unknown, location: string | undefined, report: ReturnType<typeof reporterAtStart>, originalCause: unknown = cause): string {
    const site = location ?? (this.adapter === desktop ? desktopLocation(subsystem, operation) : undefined)
    if (site) report(site, subsystem, operation, cause)
    const object = originalCause && typeof originalCause === 'object' ? originalCause : undefined
    const previous = object && this.failures.get(object)
    if (previous) return previous
    const id = this.record(subsystem, operation, 'failed', correlation, { ...sanitizeContext(context), ...safeError(cause) }, 'error')
    if (object) this.failures.set(object, id)
    return id
  }
  /** Observe terminal rejections without journaling inputs, successful reads or returned data. */
  observe<T>(location: string, subsystem: Subsystem, operation: Operation, work: Promise<T>, eligible?: (error: unknown) => boolean): Promise<T> {
    const report = reporterAtStart()
    return work.catch(error => {
      try {
        if (!eligible || eligible(error)) this.failed(subsystem, operation, error, undefined, {}, location, report)
      } catch { this.writeFailed = true }
      throw error
    })
  }
  async run<T>(subsystem: Subsystem, operation: Operation, action: (correlation: string) => Promise<T>, correlation?: string,
    location?: string, verified?: (result: T) => boolean): Promise<T> {
    const report = reporterAtStart()
    const id = this.record(subsystem, operation, 'requested', correlation)
    this.record(subsystem, operation, 'started', id)
    let result: T
    try { result = await action(id) }
    catch (error) {
      this.failed(subsystem, operation, error, id, {}, location, report)
      throw error
    }
    // The caller records pending work and terminal blockers separately.
    try { if (!verified || verified(result)) this.record(subsystem, operation, 'succeeded', id) }
    catch { this.writeFailed = true }
    return result
  }
  async stats() { await this.flush(); return { ...await this.adapter.stats(), write_failed: this.writeFailed } }
  async copy() { await this.flush(); await this.adapter.copy(await this.adapter.text(true)) }
  async export() { await this.flush(); return this.adapter.export() }
  async clear() { await this.flush(); await this.adapter.clear(); this.writeFailed = false }
}
export const diagnostics = new Diagnostics(desktop, () => currentPlatform() === 'tauri')

// Resolve on each event. Lock/logout rotate the Web journal, and a global error
// must never create a new account session or keep an old one alive.
let webJournal: (() => Diagnostics | undefined) | undefined
export function setWebJournalProvider(provider: () => Diagnostics | undefined) {
  webJournal = provider
}
export function applicationFailure(location: 'vue_handler' | 'unhandled_rejection' | 'window_error' | 'route_load', cause: unknown) {
  try {
    const journal = currentPlatform() === 'web' ? webJournal?.() ?? diagnostics : diagnostics
    journal.failure('application', 'load', cause, undefined, {}, location)
  } catch { reportFailure(location, 'application', 'load', cause) }
}
