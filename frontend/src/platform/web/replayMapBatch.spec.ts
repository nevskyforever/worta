import { expect, it } from 'vitest'
import { assertReplayAuthorTransition, type ReplaySnapshot } from './replayInventory'

function transition(count: number, patch: Record<string, unknown> = {}) {
  const before = {
    manifest: { revision: 1 }, checkpoint: { next_local_ordinal: 1 },
    author: { out: [], receipts: [], intents: [] }, sources: [], notes: [], noteHistory: [],
  }
  const out = Array.from({ length: count }, (_, i) => {
    const event = { entity_type: 'map', event_id: 'event-' + i, entity_id: 'map-' + i,
      project_id: 'project', ...(i === 1 ? patch : {}) }
    return { local_ordinal: i + 1, raw_body: JSON.stringify({ items: [{ event }] }) }
  })
  const after = { ...before, manifest: { revision: 2 }, checkpoint: { next_local_ordinal: count + 1 },
    author: { ...before.author, out } }
  return () => assertReplayAuthorTransition(before as unknown as ReplaySnapshot, after as unknown as ReplaySnapshot)
}

it('allows a single project to submit distinct maps up to the transport limit', () => {
  for (const n of [2, 3, 100]) expect(transition(n)).not.toThrow()
  expect(transition(101)).toThrow()
})

it('rejects mixed owners, duplicate map identities, duplicate events and mixed entities', () => {
  for (const patch of [{ project_id: 'other' }, { entity_id: 'map-0' }, { event_id: 'event-0' }, { entity_type: 'note' }])
    expect(transition(2, patch)).toThrow()
})
