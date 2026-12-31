import type { SyncGroup } from '@/api/syncCompatibility'

const labels: Record<SyncGroup, string> = {
  activity: 'прогресс и игра',
  document: 'документы',
  map: 'карты',
  note: 'заметки',
}

export function compatibilityWarning(
  t: (source: string, parameters?: Record<string, string>) => string,
  groups: readonly SyncGroup[],
): string {
  if (!groups.length) return t('Эта версия worta не поддерживает формат данных в облаке. Обмен приостановлен.')
  return t('Синхронизация пока недоступна для следующих данных — {groups}. Для обмена нужна версия worta с поддержкой их формата.',
    { groups: groups.map(group => t(labels[group])).join(', ') })
}
