import { eventCodes, operations, sanitizeContext, subsystems, type DiagnosticEvent } from './events'
import type { DiagnosticAdapter } from './service'

// Keep only the current unlocked session. Match diagnostics.rs limits and
// reconstruct every record from the allowlist before it reaches the journal.
export class BrowserDiagnostics implements DiagnosticAdapter {
  private rows: { json: string; timestamp: string }[] = []
  private bytes = 0

  async append(events: DiagnosticEvent[]) {
    for (const event of events) {
      const { timestamp, severity, subsystem, operation, code, correlation_id } = event
      if (event.schema_version !== 1 || !subsystems.includes(subsystem) || !operations.includes(operation)
        || !eventCodes.includes(code) || !['info', 'warning', 'error'].includes(severity)
        || typeof correlation_id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(correlation_id)
        || typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))
        || new Date(timestamp).toISOString() !== timestamp) continue
      const json = JSON.stringify({ schema_version: 1, timestamp, severity, subsystem, operation, code,
        correlation_id, context: sanitizeContext(event.context) })
      // All keys and values admitted by the wire format are ASCII.
      this.rows.push({ json, timestamp })
      this.bytes += json.length
      while (this.rows.length > 512 || this.bytes > 512 * 1024) this.bytes -= this.rows.shift()!.json.length
    }
  }

  async stats() {
    return { count: this.rows.length, bytes: this.bytes, last_event_at: this.rows.at(-1)?.timestamp ?? null }
  }

  async clear() {
    this.rows = []
    this.bytes = 0
  }

  async text(copy: boolean) {
    const total = this.rows.length
    const lines: string[] = []
    let size = 0
    for (let i = total - 1; i >= 0; i--) {
      const { json } = this.rows[i]!
      size += json.length + 1
      if (copy && (lines.length === 100 || size > 60 * 1024)) break
      lines.push(json)
    }
    const header = JSON.stringify({ type: 'worta_diagnostics', schema_version: 1, runtime: 'web',
      exported_at: new Date().toISOString(), retained_events: total, included_events: lines.length,
      truncated: lines.length < total, privacy: 'allowlisted technical fields only; session memory; no automatic upload' })
    return [header, ...lines.reverse(), ''].join('\n')
  }

  async copy(text: string) {
    await navigator.clipboard.writeText(text)
  }

  async export() {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([await this.text(false)], { type: 'application/x-ndjson' }))
    link.download = 'worta-diagnostics.jsonl'
    try {
      link.click()
      return true
    } finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000) }
  }
}
