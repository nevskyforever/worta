import { inject, type InjectionKey } from 'vue'
import { currentPlatform } from '@/platform/runtime'
import type { MindMapResponse } from '@/types/notes'
import type { MapViewport } from '@/search/mapViewport'
import type { WorkPosition } from './workPositionTransport'
import { localPosition, receivedPosition, rememberDesktopPosition, type MaterialSlot } from './desktopWorkPositions'

export interface WorkPositions {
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

export function useMapViewport() {
  const positions = inject(workPositionsKey, null)
  return {
    async loadMapViewport(map: MindMapResponse, signal: AbortSignal): Promise<MapViewport | null> {
      let latest: Extract<WorkPosition, {kind: 'map'}> | undefined
      const owners = mapOwners(map)
      const load = async () => {
        while (owners.length && !signal.aborted) {
          const owner = owners.shift()!
          const slot: MaterialSlot = { kind: 'map', project_id: map.project_id, stage_id: owner.stage_id }
          let position: WorkPosition | null = null
          if (currentPlatform() === 'tauri') {
            position = await localPosition(slot, owner.data, owner.eventId)
            if (!position && owner.eventId) position = receivedPosition(slot, owner.eventId)
          }
          if (!position && owner.eventId && positions && !signal.aborted && positions.connected?.(slot.project_id) !== false) {
            position = await positions.load(owner.eventId, signal).catch(() => null)
          }
          if (position?.kind === 'map' && position.combined === map.combined
            && (!latest || position.savedAt > latest.savedAt)) latest = position
        }
      }
      await Promise.all([load(), load(), load()])
      return signal.aborted ? null : latest?.viewport ?? null
    },
    async saveMapViewport(map: MindMapResponse, viewport: MapViewport, previous: MindMapResponse) {
      const position: WorkPosition = { kind: 'map', viewport, savedAt: Date.now(), combined: map.combined }
      const before = new Map(mapOwners(previous).map(owner => [owner.stage_id, owner]))
      for (const owner of mapOwners(map)) {
        const old = before.get(owner.stage_id)
        if (currentPlatform() === 'tauri') {
          if (!owner.data || JSON.stringify(old?.data) === JSON.stringify(owner.data)) continue
          await rememberDesktopPosition({ kind: 'map', project_id: map.project_id, stage_id: owner.stage_id }, owner.data, position)
        } else if (owner.eventId && owner.eventId !== old?.eventId && positions?.save) {
          await positions.save(owner.eventId, position).catch(() => undefined)
        }
      }
    },
  }
}
