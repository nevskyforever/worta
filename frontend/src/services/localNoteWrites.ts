import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event'
import { safeError } from '@/diagnostics/events'
import { diagnostics } from '@/diagnostics/service'
import { SQLiteProjectReadRepository } from '@/infrastructure/sqlite/projectReadRepository'
import { desktopCloudEnabled } from '@/platform/desktopCloud'
import { isWorkspaceWindow } from '@/platform/workspaceWindows'
import type { ProgressResult, Project } from '@/types/api'

const EVENT = 'nfprogress-local-note-write'

function announceWrite(payload: string | { accountWrite: true } | { preferencesWrite: true }): void {
  void Promise.resolve().then(() => emit(EVENT, payload)).catch(error => {
    // A notification failure must not turn a committed local write into a failure.
    diagnostics.record('sync', 'save', 'failed', undefined, safeError(error), 'warning')
  })
}

/** Only the native local writer publishes this event, after its command succeeds. */
export function announceLocalNoteWrite(projectId: string): void {
  announceWrite(projectId)
}

export function announceAccountWrite(): void {
  announceWrite({ accountWrite: true })
}

export function announcePreferencesWrite(): void {
  if (isWorkspaceWindow()) announceWrite({ preferencesWrite: true })
  else window.dispatchEvent(new Event('worta-settings-saved'))
}

/** Some progress writes only commit a domain event. Materialize its game
 * effects before the outbox scan instead of waiting for the next game read.
 * The account can change even when the manuscript itself is local-only. */
export async function announceProgressWrite(needsGame: boolean): Promise<void> {
  if (needsGame && desktopCloudEnabled() && window.__TAURI_INTERNALS__ !== undefined) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const result = await invoke<{ processed: number; failed: number }>('process_game_events')
      if (result.failed) diagnostics.record('game', 'progress_writer', 'failed', undefined,
        { count: result.failed, applied: result.processed }, 'warning')
    } catch (error) {
      diagnostics.record('game', 'progress_writer', 'failed', undefined, safeError(error), 'warning')
    }
  }
  announceAccountWrite()
}

export async function afterProgressWrite<T extends ProgressResult | Project>(result: T): Promise<T> {
  await announceProgressWrite(!('game' in result && result.game))
  if (!('project' in result) || result.game || result.added_symbols <= 0
    || !desktopCloudEnabled() || window.__TAURI_INTERNALS__ === undefined) return result
  const { project } = result
  if (!project.progress_heads && !project.stages.some(stage => stage.progress_heads)) return result

  // The write returned its snapshot before the cloud writing event updated the displayed streak.
  try {
    const refreshed = await new SQLiteProjectReadRepository().getProject(project.id)
    if (refreshed) return { ...result, project: refreshed }
  } catch (error) {
    diagnostics.record('projects', 'load', 'failed', undefined, safeError(error), 'warning')
  }
  return result
}

export function afterAccountWrite<T>(result: T): T {
  announceAccountWrite()
  return result
}

export function onLocalNoteWrite(listener: (projectId: string) => void, accountWrite?: () => void): Promise<UnlistenFn> {
  return listen<unknown>(EVENT, event => {
    if (event.payload && typeof event.payload === 'object') {
      if ('accountWrite' in event.payload && event.payload.accountWrite === true) accountWrite?.()
      if ('preferencesWrite' in event.payload && event.payload.preferencesWrite === true)
        window.dispatchEvent(new Event('worta-settings-saved'))
    }
    if (typeof event.payload === 'string' && event.payload) listener(event.payload)
  })
}

export function afterProjectWrite(projectId: string) {
  return <T>(result: T): T => {
    announceLocalNoteWrite(projectId)
    return result
  }
}
