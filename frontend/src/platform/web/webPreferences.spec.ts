// @vitest-environment node
import { projectDaySymbols, writingDate } from './writingDay'
import { expect, it } from 'vitest'
import { generateAccountMasterKey } from '@/crypto'
import { openPreferences, sealPreferences } from './webPreferences'

it('binds padded settings to the account, revision and key', async () => {
  const key = await generateAccountMasterKey()
  const preferences = {revision:2,values:{language:'ru',game_mode:false,inf_project:true,global_streak:true,frontend_project_filter:'завершен', notification_display_time:29}} as const
  const object = await sealPreferences(key,'user',preferences)
  expect(object.ciphertext).toHaveLength(1040)
  expect(await openPreferences(key,'user',2,object)).toEqual(preferences)
  await expect(openPreferences(key,'other',2,object)).rejects.toThrow()
  await expect(openPreferences(key,'user',3,object)).rejects.toThrow()
  await expect(openPreferences(await generateAccountMasterKey(),'user',2,object)).rejects.toThrow()
  object.ciphertext[0] = object.ciphertext[0]! ^ 1
  await expect(openPreferences(key,'user',2,object)).rejects.toThrow()
  for (const values of [{notification_display_time:0},JSON.parse('{"inf_project":1}'),{background_synch:true}]) {
    await expect(sealPreferences(key,'user',{revision:3,values})).rejects.toThrow()
  }
})

it('rejects invalid and incomplete streak schedules', async () => {
  const key = await generateAccountMasterKey()
  const rule = {streak_mode:'activity', streak_min_symbols:12, streak_change_day:'2026-02-28', streak_previous_threshold:0} as const
  for (const invalid of [{streak_min_symbols:0}, {streak_min_symbols:1.5}, {streak_min_symbols:1_000_000_001},
    {streak_change_day:'2026-02-29'}, {streak_previous_threshold:-1}]) {
    await expect(sealPreferences(key,'user',{revision:1,values:{...rule,...invalid}})).rejects.toThrow('invalid_preference')
  }
  await expect(sealPreferences(key,'user',{revision:1,values:{streak_mode:'activity'}})).rejects.toThrow('invalid_preference')
})

it('assigns the previous local day strictly before the configured minute', () => {
  const now = new Date(2026, 0, 1, 4, 29, 59)
  expect(writingDate(now, '04:30:00')).toBe('2025-12-31')
  expect(writingDate(now)).toBe('2026-01-01')
  expect(writingDate(new Date(2026, 0, 1, 4, 30), '04:30:00')).toBe('2026-01-01')
})

it('keeps canonical inventory categories separate from translated names', async () => {
  const key = await generateAccountMasterKey()
  for (const inventory_filter of ['Зелья', 'Предметы', 'Парфюм', 'Награды']) {
    const snapshot = {revision: 1, values: {inventory_filter}}
    const envelope = await sealPreferences(key, 'user', snapshot)
    expect(await openPreferences(key, 'user', 1, envelope)).toEqual(snapshot)
  }
  await expect(sealPreferences(key, 'user', {revision: 1, values: {inventory_filter: 'Potions'}})).rejects.toThrow()
})

it('nets corrections across stages, then counts only positive projects on the writing day', () => {
  const day = '2026-01-01'
  const chain = (stage_id: string | null, delta: string) => ({
    stage_id, entries: [{ writing_day: day, delta }, { writing_day: '2025-12-31', delta: '100.000000' }],
  })
  const rows = [chain(null, '-7.000000'), chain('a', '5.000001'), chain('b', '-2.000000')]
  expect(projectDaySymbols(rows, ['a', 'b'], day)).toBe(3000001n)
  expect(projectDaySymbols(rows, [], day)).toBe(0n)
  expect(projectDaySymbols(rows, ['a'], day)).toBe(5000001n)
})
