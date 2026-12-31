import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { integrationsApi } from '@/api/integrations'
import { diagnostics } from '@/diagnostics/service'
import type { DiagnosticEvent } from '@/diagnostics/events'
import type { SyncBatchResult } from '@/types/integrations'
import { initializePlatformRuntime } from './runtime'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/api/integrations', () => ({ integrationsApi: { runAllSync: vi.fn() } }))
vi.mock('./workspaceWindows', () => ({ isWorkspaceWindow: () => false }))
vi.mock('@/services/dataChanges', () => ({ announceDataChange: vi.fn() }))

const events: DiagnosticEvent[] = []
beforeEach(() => {
  vi.useFakeTimers()
  window.__TAURI_INTERNALS__ = {}
  events.length = 0
  vi.mocked(integrationsApi.runAllSync).mockReset()
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
    if (command === 'append_diagnostics') events.push(...(args as { events: DiagnosticEvent[] }).events)
    else if (command === 'runtime_info') return { version: '6.1.1', testProfile: true }
    else throw new Error('Unexpected native call')
  })
})
afterEach(async () => {
  await diagnostics.flush()
  vi.clearAllTimers()
  vi.useRealTimers()
  delete window.__TAURI_INTERNALS__
  delete window.__NFPROGRESS_RUNTIME__
})

it('keeps startup details out of diagnostics and never logs a failed migration as successful', async () => {
  vi.mocked(invoke).mockResolvedValueOnce({ startupError: 'private-path' })
  await initializePlatformRuntime()
  await diagnostics.flush()
  expect(events.map(e => e.code)).toEqual(['failed'])
  expect(JSON.stringify(events)).not.toContain('private-path')
})

it('reports a partially failed batch once, without file details, and records recovery', async () => {
  const item = { ok: false, project_id: 'private-id', stage_id: null, changed: false, symbols: null,
    error: { code: 'sync_failed', message: 'private-path' } }
  vi.mocked(integrationsApi.runAllSync)
    .mockResolvedValueOnce({ checked: 1, changed: 0, failed: 1, items: [item] })
    .mockResolvedValueOnce({ checked: 1, changed: 0, failed: 1, items: [item] })
    .mockResolvedValueOnce({ checked: 1, changed: 0, failed: 0, items: [] })
  await initializePlatformRuntime()
  await vi.advanceTimersByTimeAsync(181_000)
  const failures = events.filter(e => e.code === 'failed')
  expect(failures).toHaveLength(1)
  expect(failures[0]?.context.error_code).toBe('sync_failed')
  expect(events.at(-1)).toMatchObject({ code: 'recovered', correlation_id: failures[0]?.correlation_id })
  expect(JSON.stringify(events)).not.toContain('private')
})

it('serializes background checks and waits for a verified batch to mark recovery', async () => {
  let finish!: (value: SyncBatchResult) => void
  const complete = { checked: 1, changed: 0, failed: 0, items: [] }
  vi.mocked(integrationsApi.runAllSync)
    .mockRejectedValueOnce(new Error('private-path'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(complete)
  await initializePlatformRuntime()
  await vi.advanceTimersByTimeAsync(180_000)
  expect(integrationsApi.runAllSync).toHaveBeenCalledTimes(2)
  finish({ ...complete, failed: 1 })
  await vi.advanceTimersByTimeAsync(300)
  expect(events.some(e => e.code === 'recovered')).toBe(false)
  await vi.advanceTimersByTimeAsync(60_000)
  const checks = events.filter(e => e.operation === 'documents_sync')
  expect(checks.map(e => e.code)).toEqual(['failed', 'retrying', 'sync_result', 'retrying', 'recovered'])
  expect(new Set(checks.map(e => e.correlation_id)).size).toBe(1)
  expect(JSON.stringify(events)).not.toContain('private-path')
})
