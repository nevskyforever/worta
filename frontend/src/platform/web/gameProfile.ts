import type { AccountGameBase } from '@/cloud/gameCodec'

export function gameProfile(account: AccountGameBase) {
  return {
    level: account.level, coins: Number(account.coins), experience: Number(account.experience),
    next_level_experience: account.level < 99 ? 8000 * account.level ** 2 : null,
    health: Number(account.health), max_health: Number(account.max_health),
    inspiration: Number(account.inspiration), max_inspiration: 100,
    writing_session_streak: account.sessions?.streak ?? 0, session_streak_shields:account.equipment?.shields ?? 0, session_grade_boosts:account.equipment?.medal ?? 0,
    pending_bonuses: { challenge:account.daily?.focus ? 0.25 : 0, writing: Number(account.writing_bonus), session: account.sessions?.spark ? 0.25*(1+(account.equipment?.ink ?? 0)) : 0, manuscript: (account.equipment?.compass ?? 0)*0.25 },
  }
}
