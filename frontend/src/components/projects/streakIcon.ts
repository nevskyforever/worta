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
