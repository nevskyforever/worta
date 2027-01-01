import type { AccountGameBase, GameReward, ProjectGameEvent } from '@/cloud/gameCodec'
import { timedEffect } from '@/cloud/gameItemEffects'
import { legacyBonus } from '@/cloud/gameLegacy'
import { decimal, formatGameMicros, tenth } from '@/cloud/gameBalance'
import { writingPerfumes } from '@/cloud/perfumes'
import { progressMicros } from '@/cloud/progressCodec'
import { cabinetProjection } from './cabinetProjection'
import { inventoryEffects } from './inventoryEffects'

function roundedCoefficient(value: number) {
  return Math.max(0, Math.floor((value + 1e-9) * 20 + 0.5) / 20)
}

// A legacy local timestamp has no timezone. Replay with the offset captured
// by the writer, never with the timezone or current clock of the reader.
function rates(account: AccountGameBase, opened: Date, offset: number, record?: RecordEffect) {
  const now = opened.getTime()
  const time = (at: string) => at.endsWith('Z') ? Date.parse(at) : Date.parse(at + 'Z') - offset * 60_000
  const equipment = inventoryEffects(account.inventory.filter(item =>
    item.category !== 'Парфюм' || !writingPerfumes.has(item.item_id)))
  const effects = [
    ...(account.legacy?.buffs.map(legacyBonus) ?? []),
    ...(account.item_effects?.potions.map(([name, at]) => timedEffect(name, at)!) ?? []),
    ...equipment.positive, ...equipment.negative,
  ]

  function coefficient(target: 'coins' | 'exp') {
    const coins = target === 'coins'
    const raw = Number(progressMicros(coins ? account.coin_coefficient : account.experience_coefficient)) / 1e6
    const saved = account.legacy?.coefficients[coins ? 0 : 1]
    const skill = coins ? account.skills.profitability : account.skills.productivity
    // Older accounts can have a final coefficient with no separate base.
    // Applying their stored bonuses a second time would overstate the quote.
    if (saved === undefined && raw !== 1) return raw
    if (!skill && !effects.some(effect => effect.target === target)) return raw
    const pair = (value: number): [number, number] => coins ? [roundedCoefficient(value), 0] : [0, roundedCoefficient(value)]
    let value = Number(saved ?? 1)
    if (value === 1 && skill) {
      value += (account.level - 1) * (coins ? 0.0625 : 0.125)
      const before = pair(value)
      value += skill * 0.25
      record?.(coins ? 'Доходность' : 'Продуктивность', before, pair(value))
    }
    for (const effect of effects) {
      if (effect.target !== target || (effect.started_at && time(effect.started_at) > now)
        || (effect.expires_at && time(effect.expires_at) <= now)) continue
      const signed = effect.type === 'negative' ? -Math.abs(effect.value) : effect.value
      const before = pair(value)
      value = roundedCoefficient(value + signed * effect.stacks)
      record?.(effect.name, before, pair(value))
    }
    return roundedCoefficient(value)
  }

  // The set bonus applies before the reward rounds up to tenths, without
  // truncating a custom coefficient to the wire format a second time.
  const { sets, relics } = cabinetProjection(account.cabinet).cabinet
  const coins = coefficient('coins')
  const xp = coefficient('exp')
  let set = 1
  for (const item of sets) {
    if (!item.unlocked || item.effect_type !== 'all_rewards') continue
    const before = set
    set += item.bonus
    record?.(item.name, [coins * before, xp * before], [coins * set, xp * set])
  }
  return { coins, xp, set, relics }
}

type RecordEffect = (name: string, from: [number, number], to: [number, number]) => void

function streakRewardForCoefficients(length: number, level: number, coins: number, xp: number, global = true) {
  const base = length === 1 ? 50 : 10 * length * (1 + (level - 1) * 0.15)
  return rounded(base * coins, length === 1 ? 0 : (global ? 1000 : 100) * length * xp)
}

export function globalReward(account: AccountGameBase, length: number, opened: Date, offset: number, record?: RecordEffect) {
  const { coins, xp, set } = rates(account, opened, offset, record)
  return streakRewardForCoefficients(length, account.level, coins * set, xp * set)
}

export function streakAmounts(account: AccountGameBase, length: number, opened: Date) {
  const breakdown: Array<{ name: string; coins: number; experience: number }> = []
  // Price successive steps so rounding is attributed to the effect that caused it.
  const quote = (coins: number, xp: number) => streakRewardForCoefficients(length, account.level, coins, xp)
  const reward = globalReward(account, length, opened, -opened.getTimezoneOffset(), (name, from, to) => {
    const before = quote(...from), after = quote(...to)
    const coins = Math.round((Number(after.coins) - Number(before.coins)) * 10) / 10
    const experience = Math.round((Number(after.experience) - Number(before.experience)) * 10) / 10
    if (coins || experience) breakdown.push({ name, coins, experience })
  })
  return {
    coins: Number(reward.coins), experience: Number(reward.experience),
    ...(breakdown.length ? { effects: breakdown } : {}),
  }
}

function rounded(coins: number, experience: number): GameReward {
  return { coins: decimal(tenth(coins)), experience: decimal(tenth(experience)) }
}

// Round each reward independently before combining them into one account credit.
export function creditRewards(account: AccountGameBase, source: ProjectGameEvent, length: number, offset: number,
  goalSymbols = '0.000000') {
  const { action, header } = source
  if (action.kind !== 'writing' && action.kind !== 'completion') throw new Error('game_invalid_rule')
  const norm = Number(progressMicros(goalSymbols)) / 1e6
  if (action.kind === 'writing' && action.rewards_enabled === false && (norm || length)) throw new Error('game_invalid_rule')
  if (norm && (source.version !== 24 || action.kind !== 'writing' || progressMicros(action.fact.delta) <= 0n)) throw new Error('game_invalid_rule')
  if (action.kind === 'writing' && !length && !norm) return { ordinary: action.reward, total: action.reward }
  const { coins, xp, set, relics } = rates(account, new Date(header.updated_at), offset)
  let ordinary = action.reward
  let streak: GameReward | undefined
  let goal: GameReward | undefined
  if (action.kind === 'writing') {
    if (length) streak = streakRewardForCoefficients(length, account.level, coins * set, xp * set, false)
    if (norm) goal = rounded(norm * 0.2 * (1 + (account.level - 1) * 0.15) * coins * set, norm * 2 * xp * set)
  } else {
    const bonus = relics.reduce((sum, item) => item.effect_type === 'completion' ? sum + (item.bonus ?? 0) : sum, 0)
    let multiplier = (header.stage_id === null ? 1 : 0.25) * (set + bonus)
    if (account.specialty?.selected === 'finisher') {
      const mastery = account.specialty.mastery.finisher ?? 0
      const rank = [3, 8, 15, 25].filter(value => mastery >= value).length
      multiplier *= 1.2 + rank * 0.025
    }
    // Legacy completion uses ties to even. Only ordinary stage rewards are quartered.
    const value = Number(action.total_symbols) / 1000 + 0.5
    const units = value % 2 === 0.5 ? Math.floor(value) : Math.round(value)
    ordinary = rounded(100 * units * coins * multiplier, 10_000 * units * xp * multiplier)
    if (length) {
      const inflation = 1 + (account.level - 1) * 0.15
      streak = rounded(25 * length * coins * set * inflation, 5000 * length * xp * set)
    }
  }
  const sum = (field: keyof GameReward) => formatGameMicros(progressMicros(ordinary[field])
    + (streak ? progressMicros(streak[field]) : 0n) + (goal ? progressMicros(goal[field]) : 0n))
  return { ordinary, streak, goal, total: { coins: sum('coins'), experience: sum('experience') } }
}
