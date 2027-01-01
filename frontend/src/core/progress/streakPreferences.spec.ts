import { describe, expect, it } from 'vitest'
import { projectFixture } from '@/test/fixtures'
import { activityThreshold, displayedStreak, scheduleStreakChange, validThreshold } from './streakPreferences'
import { writingDayIsoDate } from '@/core/projects/calculations'

describe('local streak preferences', () => {
  it('changes rules at the writing-day boundary and preserves today through several saves', () => {
    const day = '2026-12-31'
    expect(activityThreshold(undefined, day)).toBeUndefined()
    const first = scheduleStreakChange({}, { streak_mode: 'activity' }, day)
    expect(activityThreshold(first, day)).toBeUndefined()
    expect(activityThreshold(first, '2027-01-01')).toBe(1)
    const second = scheduleStreakChange(first, { streak_min_symbols: 150 }, day)
    expect(activityThreshold(second, writingDayIsoDate('04:00:00', new Date(2027, 0, 1, 3, 59)))).toBeUndefined()
    expect(activityThreshold(second, writingDayIsoDate('04:00:00', new Date(2027, 0, 1, 4)))).toBe(150)
    const third = scheduleStreakChange(second, { streak_mode: 'goal' }, '2027-01-01')
    expect(activityThreshold(third, '2027-01-01')).toBe(150)
    expect(activityThreshold(third, '2027-01-02')).toBeUndefined()
    expect(scheduleStreakChange(third, { game_mode: false }, day)).toEqual({ game_mode: false })
  })

  it('uses the parent with its own tracked plan and otherwise the selected stage', () => {
    const stage = projectFixture({ id: 's', deadline: null, personal_goal: 0, infinite: true })
    const parent = projectFixture({ stages: [stage], stages_enabled: true })
    expect(displayedStreak(parent, stage, 1)).toBe(parent)
    expect(displayedStreak({ ...parent, streak_enabled: false }, stage, 1)).toBe(stage)
    const noPlan = { ...parent, deadline: null, personal_goal: 0 }
    const dailyOnly = { ...noPlan, personal_goal: 50 }
    expect(displayedStreak(dailyOnly, stage)).toBe(dailyOnly)
    expect(displayedStreak({ ...dailyOnly, infinite: true }, stage, 1)).toBe(stage)
    expect(displayedStreak(noPlan, stage, 1)).toBe(stage)
    expect(displayedStreak(noPlan, stage)).toBeNull()
    expect(displayedStreak(noPlan, null, 1)).toBeNull()
    expect(displayedStreak(stage, null, 1)).toBe(stage)
  })

  it.each([0, -1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_001])('rejects invalid limits %s', value => {
    expect(validThreshold(value)).toBe(false)
  })
})
