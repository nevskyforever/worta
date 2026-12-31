export function streakIcon(status?: string | null): string {
  if (!status || status === 'No') return 'streak-moon'
  if (status === 'Go') return 'streak-rocket'
  if (status === 'Active') return 'streak-wait'
  if (status === 'Freeze') return 'streak-frozen'
  if (status === 'Complete') return 'streak-cup'
  if (status.startsWith('Lose ')) {
    return status.endsWith(' Start') ? 'streak-restart' : 'streak-broken'
  }
  return 'streak-fire'
}

export function streakStatusLabel(
  status: string | null | undefined,
  t: (source: string, values?: Record<string, string | number>) => string,
): string {
  if (!status) return t('ещё не начат')
  if (status === 'Start') return t('начат сегодня')
  if (status === 'Go') return t('продлён сегодня')
  if (status === 'Freeze') return t('заморожен')
  if (status === 'Active') return t('ещё не продлён сегодня')
  if (status === 'Complete') return t('завершён')
  if (status.startsWith('Lose ')) {
    const lostDays = status.split(' ')[1]
    return status.endsWith(' Start')
      ? t('потерян ({days} дн.) и начат заново', { days: lostDays ?? 0 })
      : t('потерян ({days} дн.)', { days: lostDays ?? 0 })
  }
  return t('ещё не начат')
}
