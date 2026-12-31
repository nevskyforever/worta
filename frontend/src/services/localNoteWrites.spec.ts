import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentsApi } from '@/api/documents'
import { integrationsApi } from '@/api/integrations'
import { projectsApi } from '@/api/projects'
import { settingsApi } from '@/api/settings'
import { diagnostics } from '@/diagnostics/service'
import { SQLiteNotesRepository } from '@/infrastructure/sqlite/notesRepository'
import { TauriProgressRepository } from '@/infrastructure/tauri/progressRepository'
import { initializePlatformRuntime } from '@/platform/runtime'
import { projectFixture } from '@/test/fixtures'
import { announceAccountWrite, announceProgressWrite, onLocalNoteWrite } from './localNoteWrites'

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  emit: vi.fn(),
  listeners: new Set<(event: { payload: unknown }) => void>(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: bridge.emit,
  listen: async (_name: string, handler: (event: { payload: unknown }) => void) => {
    bridge.listeners.add(handler)
    return () => bridge.listeners.delete(handler)
  },
}))

describe('desktop write notifications', () => {
  const project = vi.fn()
  const account = vi.fn()
  const preferences = vi.fn()
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.spyOn(diagnostics, 'record').mockReturnValue('test')
    bridge.invoke.mockReset().mockResolvedValue({})
    bridge.emit.mockReset().mockImplementation(async (_name, payload) => {
      for (const listener of bridge.listeners) listener({ payload })
    })
    window.addEventListener('worta-settings-saved', preferences)
    await onLocalNoteWrite(project, account)
  })

  afterEach(() => {
    window.removeEventListener('worta-settings-saved', preferences)
    bridge.listeners.clear()
    window.history.replaceState({}, '', '/')
    delete window.__NFPROGRESS_RUNTIME__
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('only wakes the account once per changed file batch, including automatic refresh', async () => {
    await initializePlatformRuntime()
    bridge.invoke.mockResolvedValueOnce({ items: [{ ok: true, changed: false }, { ok: false, changed: true }] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.invoke).toHaveBeenLastCalledWith('run_all_document_sync', undefined)
    expect(account).not.toHaveBeenCalled()
    bridge.invoke.mockResolvedValueOnce({ items: [
      { ok: true, changed: true, project_id: 'p' }, { ok: true, changed: true, project_id: 'q' },
    ] }).mockResolvedValueOnce({ processed: 2, failed: 0 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.invoke.mock.calls.filter(([cmd]) => cmd === 'process_game_events')).toHaveLength(1)
    expect(account).toHaveBeenCalledOnce()
    expect(project).not.toHaveBeenCalled()
    expect(bridge.emit).toHaveBeenCalledWith('nfprogress-local-note-write', { accountWrite: true })
  })

  it('notifies the main window from a workspace without another file timer or duplicate settings sends', async () => {
    window.history.replaceState({}, '', '/notes/p?workspace_window=1')
    await initializePlatformRuntime()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['runtime_info'])
    await new SQLiteNotesRepository().update({ projectId: 'p' }, 'n', { content: 'private' })
    await settingsApi.update({ language: 'fr' })
    expect(project).toHaveBeenCalledExactlyOnceWith('p')
    expect(preferences).toHaveBeenCalledOnce()
    expect(bridge.emit).toHaveBeenLastCalledWith('nfprogress-local-note-write', { preferencesWrite: true })
    window.history.replaceState({}, '', '/')
    await settingsApi.update({ language: 'de' })
    expect(preferences).toHaveBeenCalledTimes(2)
    expect(bridge.emit).toHaveBeenCalledTimes(2)
    expect(account).not.toHaveBeenCalled()
  })

  it('settles pending game actions before the upload signal and preserves a successful progress save on failure', async () => {
    await initializePlatformRuntime()
    const saved = { added_symbols: 1, game: null }
    let settle!: () => void
    const pending = new Promise<void>(resolve => { settle = resolve })
    bridge.invoke.mockResolvedValueOnce(saved).mockReturnValueOnce(pending.then(() => ({ processed: 1, failed: 0 })))
    const operation = new TauriProgressRepository().add({ kind: 'manual', projectId: 'private-project', newTotal: 7 })
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.invoke).toHaveBeenLastCalledWith('process_game_events')
    expect(account).not.toHaveBeenCalled()
    settle()
    await expect(operation).resolves.toEqual(saved)
    expect(account).toHaveBeenCalledOnce()
    bridge.invoke.mockResolvedValueOnce({ id: 'p' }).mockRejectedValueOnce(new Error('private-failure'))
    await expect(projectsApi.completeStage('p', 'stage')).resolves.toEqual({ id: 'p' })
    expect(account).toHaveBeenCalledTimes(2)
    expect(diagnostics.record).toHaveBeenLastCalledWith('game', 'progress_writer', 'failed', undefined, expect.any(Object), 'error')
    expect(JSON.stringify(vi.mocked(diagnostics.record).mock.calls)).not.toContain('private')
    expect(JSON.stringify(bridge.emit.mock.calls)).not.toContain('private')
  })

  it('sends only exhausted game failures and records verified recovery without replaying the action', async () => {
    await initializePlatformRuntime()
    const failure = vi.spyOn(diagnostics, 'failure')
    bridge.invoke.mockResolvedValueOnce({ processed: 0, failed: 2 })
      .mockResolvedValueOnce({ processed: 1, failed: 1, recovered: 1, exhausted: 1 })
    await announceProgressWrite(true)
    expect(failure).not.toHaveBeenCalled()
    expect(diagnostics.record).toHaveBeenCalledWith('game', 'progress_writer', 'failed', undefined,
      { count: 2, applied: 0, retry: true }, 'warning')
    await announceProgressWrite(true)
    expect(failure).toHaveBeenCalledExactlyOnceWith('game', 'progress_writer', 'sync_failed', undefined,
      { count: 1, applied: 1 }, 'desktop_game')
    expect(diagnostics.record).toHaveBeenCalledWith('game', 'progress_writer', 'recovered', undefined, { count: 1 })
    expect(bridge.invoke.mock.calls.filter(([cmd]) => cmd === 'process_game_events')).toHaveLength(2)
    expect(account).toHaveBeenCalledTimes(2)
  })

  it('records a failed post-commit notification without replaying the write or disclosing the payload', async () => {
    await initializePlatformRuntime()
    bridge.emit.mockRejectedValueOnce(new Error('private-failure'))
    announceAccountWrite()
    await vi.advanceTimersByTimeAsync(0)
    expect(diagnostics.record).toHaveBeenLastCalledWith('sync', 'save', 'failed', undefined, expect.any(Object), 'error')
    expect(JSON.stringify(vi.mocked(diagnostics.record).mock.calls)).not.toContain('private')
    expect(bridge.emit).toHaveBeenCalledOnce()
  })

  it('returns the updated cloud stage streak after processing manual progress', async () => {
    const stage = projectFixture({ id: 's', parent_project_id: 'p', progress_heads: ['head'] })
    const parent = projectFixture({ id: 'p', stages: [stage] })
    const saved = { project: parent, added_symbols: 10, entry: { id: 'entry' }, game: null, warning: null }
    const updated = { ...stage, streak_length: 2, max_streak: 2, streak_status: 'Go' }
    bridge.invoke.mockResolvedValueOnce(saved).mockResolvedValueOnce({ processed: 1, failed: 0 })
      .mockResolvedValueOnce({
        mirror_status: 'healthy', project_order: ['p'], progress_entries: [],
        projects: [{ ...parent, project_id: null, payload_json: JSON.stringify(parent) }],
        stages: [{ ...stage, project_id: 'p', payload_json: JSON.stringify(updated) }],
      })

    const result = await new TauriProgressRepository().add({ kind: 'manual', projectId: 'p', stageId: 's', newTotal: stage.total })
    expect(bridge.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      'add_stage_progress', 'process_game_events', 'read_sqlite_projects',
    ])
    expect(result).toEqual({ ...saved, project: { ...parent, stages: [updated] } })
    expect(account).toHaveBeenCalledOnce()
  })

  it('keeps the committed project progress if the cloud streak refresh fails', async () => {
    const saved = { project: projectFixture({ id: 'private-project', progress_heads: ['head'] }), added_symbols: 1, game: null }
    bridge.invoke.mockResolvedValueOnce(saved).mockResolvedValueOnce({ processed: 1, failed: 0 })
      .mockRejectedValueOnce(new Error('private-failure'))
    await expect(projectsApi.recordProgress(saved.project.id, { new_total: saved.project.total })).resolves.toEqual(saved)
    expect(bridge.invoke).toHaveBeenLastCalledWith('read_sqlite_projects')
    expect(diagnostics.record).toHaveBeenCalledWith('projects', 'load', 'failed', undefined, expect.any(Object), 'error')
    expect(vi.mocked(diagnostics.record).mock.calls.filter(([area, op]) => area === 'projects' && op === 'load')).toHaveLength(1)
    expect(JSON.stringify(vi.mocked(diagnostics.record).mock.calls)).not.toContain('private')
    expect(account).toHaveBeenCalledOnce()
  })

  it('keeps already-settled rewards, equal-length edits and rejected imports separate', async () => {
    await initializePlatformRuntime()
    bridge.invoke.mockResolvedValueOnce({ changed: true, progress: { game: { ok: true } } })
      .mockResolvedValueOnce({ changed: false }).mockRejectedValueOnce(new Error('rejected'))
    await integrationsApi.runSync('p')
    await documentsApi.recordProgress({ projectId: 'p' }, { type: 'doc' })
    await expect(integrationsApi.confirmSync('p')).rejects.toThrow('rejected')
    expect(bridge.invoke).not.toHaveBeenCalledWith('process_game_events')
    expect(account).toHaveBeenCalledOnce()
    expect(project).toHaveBeenCalledExactlyOnceWith('p')
  })

  it('uses the native Word command envelope and only sends committed progress', async () => {
    await initializePlatformRuntime()
    const file = new File([], 'draft.docx')
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([5, 6]).buffer })
    bridge.invoke.mockResolvedValueOnce(30).mockResolvedValueOnce({ changed: true, progress: { game: null } })
      .mockResolvedValueOnce({ processed: 1, failed: 0 })
    const data = { bytes: [5, 6], filename: 'draft.docx' }
    await expect(integrationsApi.countWord(file)).resolves.toEqual({ symbols: 30 })
    expect(bridge.invoke).toHaveBeenLastCalledWith('count_word_document', { command: data })
    expect(account).not.toHaveBeenCalled()
    await integrationsApi.importWord('p', file, 's')
    expect(bridge.invoke).toHaveBeenCalledWith('import_word_document', { command: { ...data, projectId: 'p', stageId: 's' } })
    expect(account).toHaveBeenCalledOnce()
  })
})
