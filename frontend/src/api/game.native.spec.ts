import { beforeEach, describe, expect, it, vi } from 'vitest'

import { invoke } from '@tauri-apps/api/core'

import { gameApi } from './game'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@/platform/runtime', () => ({
  currentPlatform: () => 'tauri',
}))

describe('native Game repository adapter', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset()
    vi.mocked(invoke).mockResolvedValue({})
  })

  it.each(['sellItem', 'useItem'] as const)('wraps %s inventory arguments', async (method) => {
    await gameApi[method]({ category: 'Предметы', item_id: 'Лотерейный билет', count: 1 })
    expect(invoke).toHaveBeenLastCalledWith(method === 'sellItem' ? 'game_sell_item' : 'game_use_item', {
      payload: { category: 'Предметы', itemId: 'Лотерейный билет', count: 1 },
    })
  })

  it.each([
    ['game_start_writing_session', () => gameApi.startWritingSession({
      duration_minutes: 25, target_symbols: 200, intention: 'Продолжить черновик', mode: 'flow',
    }), { durationMinutes: 25, targetSymbols: 200, intention: 'Продолжить черновик', mode: 'flow' }],
    ['game_apply_streak_freeze', () => gameApi.applyStreakFreeze('project', 'p'), { target: 'project', projectId: 'p' }],
    ['game_select_daily_challenge', () => gameApi.selectDailyChallenge('x'), { optionId: 'x' }],
    ['game_start_weekly_challenge', () => gameApi.startWeeklyChallenge('x'), { challengeId: 'x' }],
    ['game_activate_inspiration_ability', () => gameApi.activateInspirationAbility('x'), { abilityId: 'x' }],
    ['game_resolve_creative_event', () => gameApi.resolveCreativeEvent('safe'), { choice: 'safe' }],
    ['game_select_specialization', () => gameApi.selectSpecialization('x'), { specializationId: 'x' }],
    ['game_increase_skill', () => gameApi.increaseSkill('x', 2), { skillId: 'x', points: 2 }],
    ['game_start_quest', () => gameApi.startQuest('x'), { questId: 'x' }],
    ['game_abandon_quest', () => gameApi.abandonQuest('x'), { questId: 'x' }],
    ['game_create_custom_award', () => gameApi.createCustomAward('Tea', 7, true), { name: 'Tea', price: 7, applyInflation: true }],
    ['game_update_custom_award', () => gameApi.updateCustomAward('a', { price: 8 }), { awardId: 'a', price: 8 }],
    ['game_delete_custom_award', () => gameApi.deleteCustomAward('a'), { awardId: 'a' }],
    ['game_buy_custom_award', () => gameApi.buyCustomAward('a'), { awardId: 'a', count: 1 }],
    ['game_sell_custom_award', () => gameApi.sellCustomAward('a'), { awardId: 'a', count: 1 }],
    ['game_use_custom_award', () => gameApi.useCustomAward('a'), { awardId: 'a', count: 1 }],
    ['mark_game_notification_read', () => gameApi.markNotificationRead('n'), { notificationId: 'n' }],
  ] as const)('passes %s through its typed native payload', async (name, execute, payload) => {
    await execute()
    expect(invoke).toHaveBeenCalledExactlyOnceWith(name, { payload })
  })

  it('reads and mutates Game through typed Tauri commands without HTTP', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await gameApi.state()
    await gameApi.buyItem({ category: 'Предметы', item_id: 'Лотерейный билет', count: 1 })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(invoke).toHaveBeenNthCalledWith(1, 'game_state', undefined)
    expect(invoke).toHaveBeenNthCalledWith(2, 'game_buy_item', {
      payload: { category: 'Предметы', itemId: 'Лотерейный билет', count: 1 },
    })
    fetchSpy.mockRestore()
  })
})

describe('developer streak native argument regression', () => {
  it.each([
    {type:'global' as const}, {type:'project' as const, project_id:'p'}, {type:'stage' as const, project_id:'p', stage_id:'s'},
  ])('wraps $type target in the required payload argument', async target => {
    const id = '123e4567-e89b-42d3-a456-426614174000'
    await gameApi.developerRestoreStreak(target,id)
    const nativeTarget = {type:target.type,...('project_id' in target ? {projectId:target.project_id}:{}),...('stage_id' in target ? {stageId:target.stage_id}:{})}
    expect(invoke).toHaveBeenLastCalledWith('game_developer_restore_streak',{payload:nativeTarget,correlationId:id})
    await gameApi.developerCreateStreakSeries({...target,length:5})
    expect(invoke).toHaveBeenLastCalledWith('game_developer_create_streak_series',{payload:{...nativeTarget,length:5}})
  })
})
