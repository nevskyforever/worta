import type { LotteryDraw } from '@/components/game/LotteryTicketDialog.vue'
import type { GameBuff } from '@/types/game'

export type ItemEffects = { potions: [string, string][]; draws: LotteryDraw[] }

const periods = { Часовое: 60, Суточное: 1440, Недельное: 10080 }
const bonuses = { познания: ['exp', 1], просвещения: ['exp', 10],
  доходности: ['coins', 0.5], супердоходности: ['coins', 10] } as const
const potions = new Map<string, { minutes: number; target: string; value: number }>(Object.entries(periods).flatMap(([period, minutes]) =>
  Object.entries(bonuses).map(([effect, [target, value]]) =>
    [`${period} зелье ${effect}`, {minutes, target, value}] as const)))

export function isTimedPotion(name: string) { return potions.has(name) }

export function timedEffect(name: string, start: string): GameBuff | null {
  const potion = potions.get(name)
  if (!potion) return null
  const { minutes, target, value } = potion
  const end = Date.parse(start) + minutes * 60000
  if (!Number.isFinite(end) || end > 253402300799000) return null
  return {
    name, description: 'Временный бонус предмета.', source: name, type: 'positive',
    target, value,
    duration_minutes: minutes, stacks: 1, stackable: false, started_at: start,
    expires_at: new Date(end).toISOString(), remaining_seconds: null,
  }
}

function numbers() {
  const result = new Set<number>()
  while (result.size < 5) {
    for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
      if (byte < 240) result.add(byte % 30 + 1)
      if (result.size === 5) break
    }
  }
  return [...result].sort((a,b) => a-b)
}

function draw(player_numbers: number[], winning_numbers: number[]): LotteryDraw {
  const matches = player_numbers.filter(n => winning_numbers.includes(n)).length
  return { player_numbers, winning_numbers, matches, prize: [0,0,20,100,2500,100000][matches]! }
}

export function rollTicket() { return draw(numbers(), numbers()) }

export function drawTotal(rows: unknown): number {
  const fail = (): never => { throw new Error('invalid_game_payload') }
  if (!Array.isArray(rows) || rows.length > 10000) return fail()
  let total = 0
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 4) fail()
    for (const ns of [row.player_numbers, row.winning_numbers]) {
      if (!Array.isArray(ns) || ns.length !== 5 || ns.some((n, i) =>
        !Number.isInteger(n) || n < 1 || n > 30 || (i > 0 && n <= ns[i-1]))) fail()
    }
    const expected = draw(row.player_numbers, row.winning_numbers)
    if (expected.matches !== row.matches || expected.prize !== row.prize) fail()
    total += expected.prize
  }
  return total
}
