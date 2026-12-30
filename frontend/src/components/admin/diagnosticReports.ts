import { authorized } from '@/api/admin'

export const statuses = ['new', 'in_progress', 'fixed', 'reopened'] as const
export type DiagnosticStatus = typeof statuses[number]
export interface StatusChange {
  id: string
  revision: number
  status: DiagnosticStatus
  fixed_version: string | null
}
export interface DiagnosticIssue extends StatusChange {
  platform: 'web' | 'windows' | 'macos-arm64' | 'macos-x64'
  subsystem: string
  operation: string
  location: string
  error: string
  daily: { date: string; version: string; count: number }[]
}
export interface DiagnosticSummary { schema: 1; from: string; to: string; issues: DiagnosticIssue[] }
export const versionPattern = /^(?:(?:0|[1-9][0-9]{0,3})\.){2}(?:0|[1-9][0-9]{0,3})$/
export const importLimit = 512 * 1024
const root = '/api/v1/admin/diagnostics'
const statusKeys = ['id', 'revision', 'status', 'fixed_version']
const codeKeys = ['subsystem', 'operation', 'location', 'error'] as const

function exact(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}
function positive(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function validStatus(value: Record<string, unknown>) {
  return typeof value.id === 'string' && /^[a-f0-9]{32}$/.test(value.id) && positive(value.revision)
    && statuses.includes(value.status as DiagnosticStatus)
    && (value.status === 'fixed' ? typeof value.fixed_version === 'string' && versionPattern.test(value.fixed_version)
      : value.fixed_version === null)
}
function day(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value
}
export function normalizeSummary(data: unknown): DiagnosticSummary {
  if (!exact(data, ['schema', 'from', 'to', 'issues']) || data.schema !== 1 || !day(data.from) || !day(data.to)
    || Date.parse(data.to) - Date.parse(data.from) !== 29 * 86400000
    || !Array.isArray(data.issues) || data.issues.length > 2000) throw new Error('invalid_summary')
  const ids = new Set()
  let rows = 0
  for (const item of data.issues) {
    if (!exact(item, [...statusKeys, ...codeKeys, 'platform', 'daily']) || !validStatus(item)
      || ids.has(item.id) || !['web', 'windows', 'macos-arm64', 'macos-x64'].includes(item.platform as string)
      || !codeKeys.every(key => typeof item[key] === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(item[key]))
      || !Array.isArray(item.daily) || !item.daily.length) throw new Error('invalid_issue')
    ids.add(item.id)
    const keys = new Set<string>()
    for (const row of item.daily) {
      if (++rows > 30000 || !exact(row, ['date', 'version', 'count']) || !day(row.date)
        || row.date < data.from || row.date > data.to || !positive(row.count)
        || typeof row.version !== 'string' || !versionPattern.test(row.version)
        || keys.has(row.date + row.version)) throw new Error('invalid_count')
      keys.add(row.date + row.version)
    }
  }
  return { schema: 1, from: data.from, to: data.to, issues: data.issues }
}

export async function fetchSummary(signal: AbortSignal) {
  return normalizeSummary(await authorized(root + '/summary', { signal, maxResponseBytes: 4 * 1024 * 1024 }))
}

export async function saveStatuses(updates: StatusChange[], signal: AbortSignal) {
  const ack = await authorized(root + '/statuses', { method: 'POST', signal, retryAfterRefresh: false,
    maxResponseBytes: 128, body: { schema: 1, updates } })
  if (!exact(ack, ['updated']) || ack.updated !== updates.length) throw new Error('unconfirmed_update')
}

// Report files only contain the diagnostics database's current 30-day aggregate, never an admin session.
export function downloadReport(summary: DiagnosticSummary, issues: DiagnosticIssue[], template = false) {
  const data = template
    ? { schema: 1, updates: issues.map(({ id, revision, status, fixed_version }) => ({ id, revision, status, fixed_version })) }
    : { schema: 1, from: summary.from, to: summary.to, issues }
  const link = document.createElement('a')
  const suffix = issues.length === 1 ? issues[0]!.id : issues.length
  link.download = 'worta-' + (template ? 'statuses-' : 'errors-') + summary.to + '-' + suffix + '.json'
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  try {
    link.href = url
    link.click()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 30000) }
}

export function previewUpdates(sources: string[], issues: DiagnosticIssue[]) {
  const known = new Map(issues.map(issue => [issue.id, issue]))
  const seen = new Set<string>()
  const rows: { issue: DiagnosticIssue; change: StatusChange }[] = []
  if (!sources.length || sources.length > 2000 ||
      sources.reduce((total, text) => total + text.length, 0) > importLimit) throw new Error('invalid_file')
  for (const source of sources) {
    const data: unknown = JSON.parse(source)
    if (!exact(data, ['schema', 'updates']) || data.schema !== 1 || !Array.isArray(data.updates)
      || !data.updates.length || data.updates.length > 2000) throw new Error('invalid_file')
    // The entire status format is ASCII identifiers and integers. Do not silently
    // accept duplicate object keys (JSON.parse would keep only the final value).
    if (source.replace(/[ \t\r\n]/g, '') !== JSON.stringify(data)) throw new Error('invalid_file')
    for (const update of data.updates) {
      if (!exact(update, statusKeys) || !validStatus(update)) throw new Error('invalid_file')
      const change = update as unknown as StatusChange
      if (seen.has(change.id)) throw new Error('invalid_file')
      seen.add(change.id)
      const issue = known.get(change.id)
      if (!issue || issue.revision !== change.revision) throw new Error('stale_file')
      if (issue.status !== change.status || issue.fixed_version !== change.fixed_version) rows.push({ issue, change })
    }
  }
  return rows
}

const versionOrder = new Intl.Collator('en', { numeric: true }).compare
export function series(summary: DiagnosticSummary) {
  const totals = new Map<string, number>()
  const platforms = new Map<string, number>()
  const versions = new Map<string, number>()
  const issues = summary.issues.map(issue => {
    let count = 0
    let firstVersion = issue.daily[0]!.version
    let lastDate = summary.from
    for (const entry of issue.daily) {
      count += entry.count
      totals.set(entry.date, (totals.get(entry.date) ?? 0) + entry.count)
      versions.set(entry.version, (versions.get(entry.version) ?? 0) + entry.count)
      if (entry.date > lastDate) lastDate = entry.date
      if (versionOrder(entry.version, firstVersion) < 0) firstVersion = entry.version
    }
    platforms.set(issue.platform, (platforms.get(issue.platform) ?? 0) + count)
    return { issue, count, firstVersion, lastDate }
  }).sort((a, b) => b.count - a.count)
  const days = Array.from({ length: 30 }, (_, i) =>
    new Date(Date.parse(summary.from) + i * 86400000).toISOString().slice(0, 10))
  const daily = days.map(date => totals.get(date) ?? 0)
  return {
    days, daily, issues, platforms: [...platforms].sort((a, b) => b[1] - a[1]),
    versions: [...versions].sort(([a], [b]) => versionOrder(b, a)),
    reports: (n: number) => daily.slice(-n).reduce((a, b) => a + b, 0),
  }
}
