import { inject, type InjectionKey } from 'vue'
import { currentPlatform } from '@/platform/runtime'
import type { MindMapResponse } from '@/types/notes'
import { isMapViewport, type MapViewport } from '@/search/mapViewport'
import type { WorkPosition } from './workPositionTransport'
import { localPosition, receivedPosition, rememberDesktopPosition, type MaterialSlot } from './desktopWorkPositions'

export interface WorkPositions {
  readonly accountId?: string
  connected?(projectId: string): boolean
  load(eventId: string, signal: AbortSignal): Promise<WorkPosition | null>
  save?(eventId: string, position: WorkPosition): Promise<void>
}
export const workPositionsKey: InjectionKey<WorkPositions> = Symbol('workPositions')

export function singleTip(tips: unknown): string | undefined {
  return Array.isArray(tips) && tips.length === 1 && typeof tips[0] === 'string' ? tips[0] : undefined
}

type Owner = { stage_id: string | null; eventId?: string; data?: unknown }
function mapOwners(map: MindMapResponse): Owner[] {
  if (map.positionEvents) return [...map.positionEvents]
  if (map.expected_heads) return Object.values(map.expected_heads).flatMap(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const { stage_id, data, heads } = entry
    return stage_id === null || typeof stage_id === 'string' ? [{ stage_id, data, eventId: singleTip(heads) }] : []
  })
  return [{ stage_id: map.stage_id, data: map.data }]
}

// A local view is independent of the encrypted position attached to a save.
// In particular, panning cannot replace the position of a pending Desktop edit.
function readMapView(key: string | null) {
  if (!key) return null
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (isMapViewport(saved?.viewport) && Array.isArray(saved.events)
      && saved.events.every((id: unknown) => typeof id === 'string')) {
      return { viewport: saved.viewport, events: new Set<string>(saved.events) }
    }
  } catch { /* Optional, just like local editor preferences. */ }
  return null
}

export function useMapViewport() {
  const positions = inject(workPositionsKey, null)
  // Capture the owner at mount, including for a final write during sign-out.
  const account = positions?.accountId
  const desktop = currentPlatform() === 'tauri'
  function viewKey(map: MindMapResponse) {
    if (!desktop && !account) return null
    return 'worta:map-view:' + JSON.stringify([desktop ? null : account, map.project_id, map.stage_id, map.combined])
  }
  function rememberMapView(map: MindMapResponse, viewport: MapViewport) {
    const key = viewKey(map)
    if (!key || !isMapViewport(viewport)) return
    const events = mapOwners(map).flatMap(owner => owner.eventId ? [owner.eventId] : [])
    try {
      localStorage.setItem(key, JSON.stringify({ viewport, events }))
    } catch { /* Storage restrictions must not prevent navigation or saving. */ }
  }
  return {
    rememberMapView,
    async loadMapViewport(map: MindMapResponse, signal: AbortSignal): Promise<MapViewport | null> {
      if (signal.aborted) return null
      let latest: Extract<WorkPosition, {kind: 'map'}> | undefined
      const local = readMapView(viewKey(map))
      // Only a new confirmed edit can supersede manual navigation. An older
      // stage's position must not move a combined view back to that stage.
      const owners = mapOwners(map).filter(owner => !local || (owner.eventId && !local.events.has(owner.eventId)))
      if (!owners.length) return local?.viewport ?? null
      let complete = true
      const load = async () => {
        while (owners.length && !signal.aborted) {
          const owner = owners.shift()!
          const slot: MaterialSlot = { kind: 'map', project_id: map.project_id, stage_id: owner.stage_id }
          let position: WorkPosition | null = null
          if (desktop) {
            position = await localPosition(slot, owner.data, owner.eventId)
            // SQLite had the edited data before its own server echo advanced the head.
            if (local && position) continue
            if (!position && owner.eventId) position = receivedPosition(slot, owner.eventId)
          }
          if (!position && owner.eventId && positions && !signal.aborted && positions.connected?.(slot.project_id) !== false) {
            position = await positions.load(owner.eventId, signal).catch(() => null)
          }
          if (owner.eventId && !position) complete = false
          if (position?.kind === 'map' && position.combined === map.combined
            && (!latest || position.savedAt > latest.savedAt)) latest = position
        }
      }
      await Promise.all([load(), load(), load()])
      if (signal.aborted) return null
      // Reopen a received position offline, but allow a missing stage to
      // supply its position on a later visit to a combined map.
      if (complete && latest) rememberMapView(map, latest.viewport)
      return latest?.viewport ?? local?.viewport ?? null
    },
    async saveMapViewport(map: MindMapResponse, viewport: MapViewport, previous: MindMapResponse) {
      const position: WorkPosition = { kind: 'map', viewport, savedAt: Date.now(), combined: map.combined }
      const before = new Map(mapOwners(previous).map(owner => [owner.stage_id, owner]))
      for (const owner of mapOwners(map)) {
        const old = before.get(owner.stage_id)
        if (desktop) {
          if (!owner.data || JSON.stringify(old?.data) === JSON.stringify(owner.data)) continue
          await rememberDesktopPosition({ kind: 'map', project_id: map.project_id, stage_id: owner.stage_id }, owner.data, position)
        } else if (owner.eventId && owner.eventId !== old?.eventId && positions?.save) {
          await positions.save(owner.eventId, position).catch(() => undefined)
        }
      }
    },
  }
}
