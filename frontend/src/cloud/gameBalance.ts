import type { AccountGameBase } from './gameCodec'
import { progressMicros } from './progressCodec'

export function formatGameMicros(value: bigint): string {
  const magnitude = value < 0n ? -value : value
  if (magnitude > 1_000_000_000_000_000_000n) throw new Error('game_invalid_rule')
  return `${value < 0n ? '-' : ''}${magnitude / 1_000_000n}.${String(magnitude % 1_000_000n).padStart(6, '0')}`
}

/** Only merging existing purchases can create debt. Credits can pay it off in stages. */
export function changeGameAmount(account: AccountGameBase, field: 'coins' | 'experience', delta: bigint) {
  const value = progressMicros(account[field]) + delta
  if (value < 0n && (field !== 'coins' || delta < 0n)) throw new Error('game_invalid_rule')
  account[field] = formatGameMicros(value)
}
