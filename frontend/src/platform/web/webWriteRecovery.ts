import { ApiError } from '@/api/client'
import type { BrowserCloudProjectRead, EmptyCatalogRead } from './cloudRead'
import { replaySame } from './replayRecords'

export type GameSnapshot = BrowserCloudProjectRead | EmptyCatalogRead

// These server checks run before applying the batch. Neither a transport
// failure nor a rejected parent is permission to write a second time.
export function refusedSnapshot(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409
    && ['workspace_snapshot_changed', 'catalog_snapshot_changed', 'web_game_snapshot_changed'].includes(error.code)
}

// Workspace writes have a separate authenticated readback. On an ambiguous
// response, retain the transport error until that exact event is proven.
export async function uploadReceipt(request: Promise<unknown>): Promise<ApiError | undefined> {
  try { await request }
  catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error
    return error
  }
}

export function gameEpoch(read: GameSnapshot) {
  return read.projectId === null ? read.catalogEpoch : read.planHead?.epoch
}

// An account-wide cursor can advance without changing the state the user
// acted on. Never carry a trade or skill purchase to a different game head.
export function sameGame(before: GameSnapshot | undefined, current: GameSnapshot, cursor: number) {
  if (!before || before.cursor !== cursor || current.cursor < cursor || before.projectId !== current.projectId
    || gameEpoch(before) === undefined || gameEpoch(before) !== gameEpoch(current)
    || before.game?.resolutionPending || current.game?.resolutionPending
    || !replaySame(before.game?.head, current.game?.head) || !replaySame(before.game?.state, current.game?.state)) return false
  if (before.projectId === null || current.projectId === null) return !!before.game || current.cursor === cursor
  return replaySame(before.planHead, current.planHead)
}

// Only re-pin explicitly refused or still unsent edits. A changed target,
// stage membership, unit or authority always needs a fresh user decision.
export function sameWorkspace(before: BrowserCloudProjectRead | undefined, current: BrowserCloudProjectRead, cursor: number) {
  return !!before && before.cursor === cursor && current.cursor >= cursor && before.projectId === current.projectId
    && !!before.planHead && replaySame(before.planHead, current.planHead)
    && before.nativeBootstrap === current.nativeBootstrap && replaySame(before.structure, current.structure)
}
