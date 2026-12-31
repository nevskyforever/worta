import type { AccountGameBase } from '@/cloud/gameCodec'
import { timedEffect } from '@/cloud/gameItemEffects'
import { legacyBonus } from '@/cloud/gameLegacy'
import { streakReward, streakRewardForCoefficients } from '@/cloud/gameProjectTransition'
import { writingPerfumes } from '@/cloud/perfumes'
import { progressMicros } from '@/cloud/progressCodec'
import { cabinetProjection } from './cabinetProjection'
import { inventoryEffects } from './inventoryEffects'

function roundedCoefficient(value: number) {
  return Math.max(0, Math.floor((value + 1e-9) * 20 + 0.5) / 20)
}

// Project effects onto a temporary pair of coefficients. Signed game actions
// and their validation always use the original account, including its rounding.
export function streakAmounts(account: AccountGameBase, length: number, opened: Date) {
  const payout = streakReward(account, length)
  const now = opened.getTime()
  const equipment = inventoryEffects(account.inventory.filter(item =>
    item.category !== 'Парфюм' || !writingPerfumes.has(item.item_id)))
  const effects = [
    ...(account.legacy?.buffs.map(legacyBonus) ?? []),
    ...(account.item_effects?.potions.map(([name, at]) => timedEffect(name, at)!) ?? []),
    ...equipment.positive, ...equipment.negative,
  ]

  const breakdown: Array<{ name: string; coins: number; experience: number }> = []
  const quote = (coins: number, xp: number) => streakRewardForCoefficients(length, account.level, coins, xp)
  type Amounts = ReturnType<typeof quote>
  // Price successive steps so rounding is attributed to the effect that caused it.
  function record(name: string, before: Amounts, after: Amounts) {
    const coins = Math.round((Number(after.coins) - Number(before.coins)) * 10) / 10
    const experience = Math.round((Number(after.experience) - Number(before.experience)) * 10) / 10
    if (coins || experience) breakdown.push({ name, coins, experience })
  }

  function coefficient(target: 'coins' | 'exp') {
    const coins = target === 'coins'
    const raw = Number(progressMicros(coins ? account.coin_coefficient : account.experience_coefficient)) / 1e6
    const saved = account.legacy?.coefficients[coins ? 0 : 1]
    const skill = coins ? account.skills.profitability : account.skills.productivity
    // Older accounts can have a final coefficient with no separate base.
    // Applying their stored bonuses a second time would overstate the quote.
    if (saved === undefined && raw !== 1) return raw
    if (!skill && !effects.some(effect => effect.target === target)) return raw
    const price = (value: number) => coins ? quote(roundedCoefficient(value), 0) : quote(0, roundedCoefficient(value))
    let value = Number(saved ?? 1)
    if (value === 1 && skill) {
      value += (account.level - 1) * (coins ? 0.0625 : 0.125)
      const before = price(value)
      value += skill * 0.25
      record(coins ? 'Доходность' : 'Продуктивность', before, price(value))
    }
    for (const effect of effects) {
      if (effect.target !== target || (effect.started_at && Date.parse(effect.started_at) > now)
        || (effect.expires_at && Date.parse(effect.expires_at) <= now)) continue
      const signed = effect.type === 'negative' ? -Math.abs(effect.value) : effect.value
      const before = price(value)
      value = roundedCoefficient(value + signed * effect.stacks)
      record(effect.name, before, price(value))
    }
    return roundedCoefficient(value)
  }

  // The set bonus applies before the reward rounds up to tenths, without
  // truncating a custom coefficient to the wire format a second time.
  const { sets } = cabinetProjection(account.cabinet).cabinet
  const coinCf = coefficient('coins')
  const xpCf = coefficient('exp')
  let factor = 1
  let estimate = quote(coinCf, xpCf)
  for (const set of sets) {
    if (!set.unlocked || set.effect_type !== 'all_rewards') continue
    const before = estimate
    factor += set.bonus
    estimate = quote(coinCf * factor, xpCf * factor)
    record(set.name, before, estimate)
  }
  const amounts = {
    coins: Number(estimate.coins), experience: Number(estimate.experience),
    ...(breakdown.length ? { effects: breakdown } : {}),
  }
  if (estimate.coins === payout.coins && estimate.experience === payout.experience) return amounts
  return { ...amounts, payout: { coins: Number(payout.coins), experience: Number(payout.experience) } }
}
