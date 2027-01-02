import { describe, expect, it } from 'vitest'
import fixture from './__fixtures__/gameCodecV1.json'
import { canonical } from './projectMetadataCodec'
import { frameGameEvent, unframeGameEvent, validateGameEvent, GAME_LIMITS, type GameEvent } from './gameCodec'
import { asAccountMasterKey, decryptObjectBytes, encryptObjectBytes, type ObjectCryptoEnvelope } from '@/crypto'
import { decryptAccountObject, encryptAccountObject } from '@/crypto/accountObjectCrypto'

const examples = fixture.examples.map(v => ({ ...v, event: v.event as GameEvent }))
describe('Game codec cross-language contract', () => {
  it('accepts a local activity day only as a native v25 account action without project data', () => {
    const header = examples.find(item => item.name === 'linked-reward')!.event.header
    if (header.scope !== 'account') throw Error('fixture')
    const action = { kind: 'local_activity_day' as const, writing_day: '2026-10-02', utc_offset_minutes: 0, rewards_enabled: true }
    const event = { version: 25 as const, header, action }
    expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
    validateGameEvent({ ...event, action: { ...action, rewards_enabled: false, utc_offset_minutes: 840 } })
    for (const version of [1, 2, 22, 23, 24, 26]) expect(() => validateGameEvent({ ...event, version })).toThrow()
    for (const patch of [{ writing_day: '2026-02-29' }, { writing_day: '0000-01-01' }, { utc_offset_minutes: 841 }, { utc_offset_minutes: -841 },
      { utc_offset_minutes: 0.1 }, { rewards_enabled: 1 }, { project_id: 'p' }, { reward: {} }])
      expect(() => validateGameEvent({ ...event, action: { ...action, ...patch } })).toThrow()
    for (const patch of [{ rule: 'legacy-game-v1' }, { rule: 'python-game-v1' }, { parents: [] },
      { parents: [...header.parents, crypto.randomUUID()].sort() }])
      expect(() => validateGameEvent({ ...event, header: { ...header, ...patch } })).toThrow()
    const project = examples.find(item => item.name === 'progress-reward-source')!.event
    expect(() => validateGameEvent({ ...event, header: project.header })).toThrow()
    for (const item of examples) expect(() => validateGameEvent({ ...item.event, version: 25 })).toThrow()
  })

  it.each([
    ['2026-12-31T09:59:59.999999Z', 840, '2026-12-31'],
    ['2026-12-31T10:00:00.000000Z', 840, '2027-01-01'],
    ['2024-03-01T13:59:59.999999Z', -840, '2024-02-29'],
    ['2024-03-01T14:00:00.000000Z', -840, '2024-03-01'],
  ] as const)('limits v25 to today or yesterday at %s with offset %i', (updated_at, utc_offset_minutes, today) => {
    const header = examples.find(item => item.name === 'linked-reward')!.event.header
    const validate = (days: number) => {
      const writing_day = new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10)
      validateGameEvent({ version: 25, header: { ...header, updated_at },
        action: { kind: 'local_activity_day', writing_day, utc_offset_minutes, rewards_enabled: false } })
    }
    validate(0)
    validate(-1)
    expect(() => validate(1)).toThrow()
    expect(() => validate(-2)).toThrow()
  })

  it('limits signed edits and the activity rule to native v24 writing proofs', () => {
    const source = examples.find(item => item.name === 'progress-reward-source')!.event
    if (source.header.scope !== 'project' || source.action.kind !== 'writing') throw Error('fixture')
    const fact = { ...source.action.fact, delta: '0.000000', edited_symbols: 8 }
    const action = { ...source.action, activity_threshold: 8, rewards_enabled: true, fact,
      reward: { coins: '0.000000', experience: '0.000000' } }
    const event = { version: 24 as const, header: source.header, action }
    expect(unframeGameEvent(frameGameEvent(event), 'project')).toEqual(event)
    validateGameEvent({ ...event, action: { ...action, fact: { ...fact, delta: '-8.000000' } } })
    validateGameEvent({ ...event, action: { ...action, activity_threshold: null, rewards_enabled: false } })
    const stage = { stage_id: 'a', progress_event_id: action.progress_event_id }
    const sibling = { stage_id: 'b', progress_event_id: crypto.randomUUID() }
    const aggregate = { ...action, progress_entity_id: 'stage:a', stage_progress: [stage, sibling] }
    validateGameEvent({ ...event, action: aggregate })
    for (const stage_progress of [[], [sibling], [sibling, stage], [stage, stage],
      [stage, { ...sibling, progress_event_id: stage.progress_event_id }]]) {
      expect(() => validateGameEvent({ ...event, action: { ...aggregate, stage_progress } })).toThrow()
    }
    expect(() => validateGameEvent({ ...event, version: 1 })).toThrow()
    expect(() => validateGameEvent({ ...source, action: { ...source.action, fact } })).toThrow()
    for (const patch of [{ fact: { ...source.action.fact, delta: '0.000000' } },
      { fact: { ...fact, delta: '-9.000000' } }, { fact: { ...fact, edited_symbols: 0 } },
      { activity_threshold: -1 }, { activity_threshold: 1.1 }, { activity_threshold: 1_000_000_001 },
      { rewards_enabled: 1 }, { extra: 'unsupported' }]) {
      expect(() => validateGameEvent({ ...event, action: { ...action, ...patch } })).toThrow()
    }
  })

  it('binds local reward days and timezone to the v23 native account credit only', () => {
    const source = examples.find(item => item.name === 'linked-reward')!.event
    if (source.header.scope !== 'account' || source.action.kind !== 'reward') throw Error('fixture')
    const action = { ...source.action, streak_days: GAME_LIMITS.days, utc_offset_minutes: -840 }
    const event = { version: 23 as const, header: source.header, action }
    expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
    expect(() => validateGameEvent({ ...source, version: 23 })).toThrow()
    expect(() => validateGameEvent({ ...event, version: 1 })).toThrow()
    expect(() => validateGameEvent({ ...event, header: { ...event.header, rule: 'python-game-v1' } })).toThrow()
    for (const patch of [{ streak_days: -1 }, { streak_days: 1.5 }, { streak_days: GAME_LIMITS.days + 1 },
      { utc_offset_minutes: 841 }, { utc_offset_minutes: -841 }, { utc_offset_minutes: 0.1 }, { extra: 1 }])
      expect(() => validateGameEvent({ ...event, action: { ...action, ...patch } })).toThrow()
    const global = examples.find(item => item.name === 'global-streak')!.event
    if (global.action.kind !== 'global_streak') throw Error('fixture')
    validateGameEvent({ ...global, version: 23 })
    for (const ids of [[], [crypto.randomUUID(), crypto.randomUUID()].sort()])
      expect(() => validateGameEvent({ ...global, version: 23, action: { ...global.action, project_action_ids: ids } })).toThrow()
  })

  it('restricts grouped calendar days to v22 with distinct, ordered owner proofs', () => {
    const root = examples.find(item => item.name === 'account-genesis')!.event.header
    if (root.scope !== 'account') throw Error('fixture')
    const id = crypto.randomUUID()
    const header = { ...root, rule: 'native-game-v1' as const, event_id: id, entity_id: 'game:' + id,
      revision: 2, parents: [root.event_id] }
    // UTF-16 order differs from scalar order for this pair, as in Desktop.
    const first = { stage_id: '😀', project_event_id: crypto.randomUUID() }
    const second = { stage_id: '\ue000', project_event_id: crypto.randomUUID() }
    const action = { kind: 'auto_freeze' as const, writing_day: '2027-01-03', project_id: 'p',
      targets: [first, second], before_count: 2, after_count: 1 }
    const event = { version: 22 as const, header, action }
    expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
    const planned = { ...event, action: { kind: 'planned_day' as const, writing_day: action.writing_day,
      project_id: 'p', targets: [{ ...first, stage_id: null }] } }
    expect(unframeGameEvent(frameGameEvent(planned), 'account')).toEqual(planned)
    for (const value of [event, planned]) {
      expect(() => validateGameEvent({ ...value, version: 1 })).toThrow()
      expect(() => validateGameEvent({ ...value, header: { ...header, rule: 'python-game-v1' } })).toThrow()
      for (const targets of [[], [second, first], [first, { ...second, stage_id: first.stage_id }],
        [first, { ...second, project_event_id: first.project_event_id }], [{ ...first, stage_id: null }, second],
        [{ ...first, project_event_id: id }], [{ ...first, project_event_id: root.event_id }],
        [{ ...first, extra: 1 }], Array.from({ length: 513 }, (_, i) =>
          ({ stage_id: String(1000 + i), project_event_id: crypto.randomUUID() }))]) {
        expect(() => validateGameEvent({ ...value, action: { ...value.action, targets } })).toThrow()
      }
    }
    for (const patch of [{ writing_day: '2027-02-29' }, { kind: 'planned_day' }, { after_count: 0 },
      { before_count: 0, after_count: -1 }, { project_id: null }]) {
      expect(() => validateGameEvent({ ...event, action: { ...action, ...patch } })).toThrow()
    }
  })

  it('preserves authenticated legacy bonuses and rejects downgrades and invalid effect data', () => {
    const source = examples.find(item => item.name === 'account-genesis')!.event
    if (source.action.kind !== 'genesis') throw new Error('genesis')
    const base = source.action.base
    const legacy = {buffs: [
      ['⭐️ Квестовая специализация: опыт','2026-07-14T23:47:49.846175',null,'0.465000',null,'permanent'],
      ['🧪⚡️ Супер бустер опыта','2026-09-04T04:06:31.149420','2026-09-11T05:06:31.149420','10.000000',60,'extended'],
    ],coefficients:['1.000000','1.000000','0.000000'],completed:{},receipts:{},savings:null}
    const event = {...source, version:18, action:{kind:'genesis',base:{...source.action.base,legacy}}} as GameEvent
    expect(unframeGameEvent(frameGameEvent(event),'account')).toEqual(event)
    expect(()=>validateGameEvent({...event,version:16})).toThrow()
    for (const [index,patch] of [[0,'unknown'],[1,'not a date'],[2,'2026-07-01T10:00:00'],[3,'20.000000'],[4,0]] as const) {
      const bad = structuredClone(legacy)
      bad.buffs[1]![index] = patch
      expect(()=>validateGameEvent({...event,action:{kind:'genesis',base:{...base,legacy:bad}}})).toThrow()
    }
  })
  it('requires explicit v5 and a canonical cabinet with unique earned milestones', () => {
    const source = examples.find(item => item.name === 'account-genesis')!.event
    if (source.action.kind !== 'genesis') throw new Error('genesis')
    const base = source.action.base
    const cabinet = { relics:['ink_candle'], journeys:[{owner:'project:one',milestones:[10,25]}] }
    const event = { ...source, version:5, action:{kind:'genesis',base:{ ...source.action.base,cabinet }} } as GameEvent
    expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
    expect(() => validateGameEvent({...event,version:1})).toThrow()
    expect(() => validateGameEvent({...source,version:5})).toThrow()
    for (const invalid of [{relics:['unknown']}, {relics:['ink_candle','ink_candle']},
       {journeys:[...cabinet.journeys,...cabinet.journeys]}, {journeys:[{owner:'project:one',milestones:[10,10]}]},
       {journeys:[{owner:'project:one',milestones:[11]}]}, {relics:[],journeys:[]}]) {
      expect(() => validateGameEvent({...event,action:{kind:'genesis',base:{
        ...base, cabinet:{...cabinet,...invalid},
      }}})).toThrow()
    }
  })
  it.each(examples)('$name exact canonical bytes and frame allocation', v => {
    expect(canonical(v.event)).toBe(v.canonical_json)
    const frame = frameGameEvent(v.event)
    expect(Buffer.from(frame).toString('hex')).toBe(v.frame_hex)
    expect(unframeGameEvent(frame, v.event.header.scope)).toEqual(v.event)
    expect(() => unframeGameEvent(frame, v.event.header.scope === 'project' ? 'account' : 'project')).toThrow('game_codec_unsupported')
    for (const codec of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      const wrong = frame.slice(); wrong[9] = codec
      expect(() => unframeGameEvent(wrong, v.event.header.scope)).toThrow('game_codec_unsupported')
    }
  })
  it.each(examples)('$name rejects arbitrary fields at each boundary', v => {
    for (const path of [[], ['header'], ['action']]) {
      const e = structuredClone(v.event) as unknown as Record<string, unknown>
      const node = path.reduce((n, k) => n[k] as Record<string, unknown>, e)
      node.extra = { raw_snapshot: true }
      expect(() => validateGameEvent(e)).toThrow()
    }
    const e = structuredClone(v.event); e.header.entity_id += ':foreign'
    expect(() => validateGameEvent(e)).toThrow()
  })
  it('rejects malformed UTF-8, lengths, compression, noncanonical JSON and overflow', () => {
    const event = examples[0]!.event, f = frameGameEvent(event)
    for (const offset of [8, 10, 11, 12, 16]) {
      const wrong = f.slice(); wrong[offset] = wrong[offset]! ^ 1
      expect(() => unframeGameEvent(wrong, 'project')).toThrow()
    }
    const wrong = f.slice(); wrong[21] = 0xff
    expect(() => unframeGameEvent(wrong, 'project')).toThrow()
    expect(() => unframeGameEvent(new Uint8Array(GAME_LIMITS.frameBytes + 1), 'project')).toThrow('game_resource_limit')
    const pretty = new TextEncoder().encode(JSON.stringify(event, null, 2))
    const noncanonical = new Uint8Array(20 + pretty.length); noncanonical.set(f.subarray(0, 20)); noncanonical.set(pretty, 20)
    const view = new DataView(noncanonical.buffer); view.setUint32(12, pretty.length); view.setUint32(16, pretty.length)
    expect(() => unframeGameEvent(noncanonical, 'project')).toThrow()
    const bad = structuredClone(event)
    if (bad.action.kind !== 'genesis' || !('history' in bad.action.base)) throw new Error('fixture')
    bad.action.base.history = Array.from({ length: GAME_LIMITS.days + 1 }, () => ({ day: '2026-10-01', frozen: false }))
    expect(() => frameGameEvent(bad)).toThrow('game_resource_limit')
  })
  it('preserves exact source identity and disambiguates completion scope', () => {
    const writing = structuredClone(examples.find(e => e.name === 'progress-reward-source')!.event)
    if (writing.action.kind !== 'writing') throw new Error('fixture')
    // Canonical UTC instant and local writing day intentionally differ.
    expect(() => validateGameEvent(writing)).not.toThrow()
    writing.action.progress_entity_id = 'stage:foreign'
    expect(() => validateGameEvent(writing)).toThrow()
    const stage = structuredClone(examples.find(e => e.name === 'stage-completion')!.event)
    if (stage.header.scope !== 'project' || stage.action.kind !== 'completion') throw new Error('fixture')
    stage.header.stage_id = 'project'; stage.action.progress_entity_id = 'stage:project'; stage.header.entity_id = `game:stage:project:${stage.header.event_id}`
    stage.action.completion_id = 'completion:["p",null]'
    expect(() => validateGameEvent(stage)).toThrow()
    stage.action.completion_id = 'completion:["p","project"]'
    expect(() => validateGameEvent(stage)).not.toThrow()
  })
  it('bounds decimals, claim identity, inventory counts and rejects unknown rules', () => {
    const e = structuredClone(examples.find(v => v.name === 'account-genesis')!.event)
    if (e.action.kind !== 'genesis' || e.header.scope !== 'account' || !('coins' in e.action.base)) throw new Error('fixture')
    e.action.base.coins = '1000000000001.000000'
    expect(() => validateGameEvent(e)).toThrow()
    e.action.base.coins = '250.000000'; e.action.base.inventory[0]!.count = 10001
    expect(() => validateGameEvent(e)).toThrow()
    e.action.base.inventory[0]!.count = 2; e.action.base.completion_claims.push(e.action.base.completion_claims[0]!)
    expect(() => validateGameEvent(e)).toThrow()
    const r = structuredClone(examples.find(v => v.name === 'linked-reward')!.event)
    if (r.action.kind !== 'reward') throw new Error('fixture')
    r.action.reward_id = 'reward:other'
    expect(() => validateGameEvent(r)).toThrow()
    const rule = structuredClone(examples[2]!.event) as unknown as { header: { rule: string } }
    rule.header.rule = 'future-game-rule'
    expect(() => validateGameEvent(rule)).toThrow()
  })
})

it('production project/account crypto separates Game scopes and every action identity', async () => {
  const amk = asAccountMasterKey(new Uint8Array(32).fill(71))
  const e = examples[0]!.event, h = e.header
  if (h.scope !== 'project') throw new Error('fixture')
  const context = { userId: h.account_id, projectId: h.project_id, entityType: 'project_game', entityId: h.entity_id }
  const envelope = await encryptObjectBytes(amk, context, frameGameEvent(e))
  expect(unframeGameEvent(await decryptObjectBytes(amk, context, envelope), 'project')).toEqual(e)
  for (const changed of [
    { ...context, projectId: 'p2' },
    { ...context, entityId: `game:stage:s1:${h.event_id}` },
    { ...context, entityId: `game:stage:s2:${h.event_id}` },
    ...['note', 'map', 'document', 'progress'].map(entityType => ({ ...context, entityType })),
  ]) await expect(decryptObjectBytes(amk, changed, envelope)).rejects.toThrow()
  const account = examples.find(v => v.name === 'account-genesis')!.event
  const a = account.header
  const accountContext = { userId: a.account_id, scope: 'account' as const, entityId: a.entity_id, entityType: 'account_game' }
  const accountEnvelope = await encryptAccountObject(amk, accountContext, frameGameEvent(account))
  expect(unframeGameEvent(await decryptAccountObject(amk, accountContext, accountEnvelope), 'account')).toEqual(account)
  for (const changed of [
    { ...accountContext, userId: '123e4567-e89b-42d3-a456-000000000099' },
    { ...accountContext, entityId: 'game:123e4567-e89b-42d3-a456-000000000099' },
    { ...accountContext, entityType: 'folder' },
  ]) await expect(decryptAccountObject(amk, changed, accountEnvelope)).rejects.toThrow()
  await expect(decryptObjectBytes(amk, context, accountEnvelope as unknown as ObjectCryptoEnvelope)).rejects.toThrow()
  await expect(decryptAccountObject(amk, accountContext, { ...envelope, crypto_version: 2, aad_version: 2 })).rejects.toThrow()
})

it('admits only a versioned standalone loss with no fabricated progress references', () => {
  const event = structuredClone(examples.find(v => v.name === 'global-streak')?.event ?? examples.find(v => v.event.action.kind === 'global_streak')!.event)
  if (event.header.scope !== 'account' || event.action.kind !== 'global_streak') throw new Error('fixture')
  const a = event.action
  event.version = 2
  a.project_action_ids = []
  a.writing_day = '2026-10-03'
  a.after = {...a.before, history:[], freezes:0, lost_day:'2026-10-03', lost_length:a.before.history.length}
  a.reward = {coins:'0.000000', experience:'0.000000'}
  expect(unframeGameEvent(frameGameEvent(event), 'account')).toEqual(event)
  event.version = 1
  expect(() => validateGameEvent(event)).toThrow()
  event.version = 2
  a.after.lost_length++
  expect(() => validateGameEvent(event)).toThrow()
  a.after.lost_length--
  a.reward.coins = '1.000000'
  expect(() => validateGameEvent(event)).toThrow()
})
