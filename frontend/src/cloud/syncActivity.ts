import { shallowRef } from 'vue'
import { diagnostics } from '@/diagnostics/service'

// Protocol phases only. No project names, IDs, text or keys in the journal.
export const syncActivity = shallowRef({ stage: '', cycle: 0, started: 0 })
export function startCycle(continuing: boolean) {
  const prior = syncActivity.value
  syncActivity.value = { stage: '', cycle: continuing ? prior.cycle + 1 : 1, started: Date.now() }
}
export const gameStep=shallowRef({done:0,total:0})
export function reportStage(stage: string) {
  gameStep.value={done:0,total:0}
  syncActivity.value = { ...syncActivity.value, stage }
}

const kinds: Record<string, string> = {
  'Синхронизация': 'prepare', 'Настройки': 'preferences', 'Проекты': 'transport',
  'Параметры проекта': 'metadata', 'Этапы': 'structure', 'Обложка': 'cover',
  'Прогресс': 'progress', 'Тексты': 'documents', 'Карты': 'maps', 'Заметки': 'notes',
  'Список проектов': 'catalog', 'Синхронизация игрового прогресса': 'game',
  'Подтверждение': 'confirm', 'Уведомления': 'notifications',
}

export function phaseCode(label: string) { return 'phase_' + kinds[label] }

export function phaseJournal(correlation?: string) {
  let start = Date.now()
  let previous: string | undefined
  return (label?: string, project = 0, step = 0) => {
    const now = Date.now()
    if (previous) diagnostics.record('sync', 'sync_phase', 'phase_end', correlation,
      { target_type: previous, duration_ms: now - start, cycle: syncActivity.value.cycle })
    start = now
    previous = label && phaseCode(label)
    if (previous) correlation = diagnostics.record('sync', 'sync_phase', 'started', correlation,
      { target_type: previous, project_index: project, step: step + 1 })
  }
}
