import { ref, watch } from 'vue'
import { SQLiteSettingsRepository } from '@/infrastructure/sqlite/settingsRepository'
import { currentPlatform } from '@/platform/runtime'
import { awardIcons } from './gameArt'

type AwardIcon = typeof awardIcons[number]
const key = 'frontend_award_icons'
const sqlite = new SQLiteSettingsRepository()
// SQLite stores the palette in a single settings value. Serialize read-modify-write
// operations across rapid edits, including when leaving and reopening the tab.
let pendingWrite = Promise.resolve()

function parse(value: unknown): Map<string, AwardIcon> {
  const valid = new Map<string, AwardIcon>()
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [id, icon] of Object.entries(value)) {
      if (typeof icon === 'string' && awardIcons.some(name => name === icon)) valid.set(id, icon as AwardIcon)
    }
  }
  return valid
}

export function useAwardAppearance(ids: () => string[], onError: () => void) {
  const icons = ref(new Map<string, AwardIcon>())
  const desktop = currentPlatform() === 'tauri'
  let revision = 0

  watch(ids, async () => {
    if (!desktop) return
    const request = ++revision
    try {
      await pendingWrite
      if (request !== revision) return
      const saved = await sqlite.getAll()
      if (request === revision) icons.value = parse(saved[key])
    } catch {
      // An unavailable local preference must not prevent use of the awards.
      if (request === revision) onError()
    }
  }, { immediate: true })

  function setIcon(id: string, icon: AwardIcon) {
    if (icon === 'cup') icons.value.delete(id)
    else icons.value.set(id, icon)
    if (!desktop) return pendingWrite
    ++revision
    pendingWrite = pendingWrite.then(async () => {
      const saved = parse((await sqlite.getAll())[key])
      if (icon === 'cup') saved.delete(id)
      else saved.set(id, icon)
      await sqlite.set(key, Object.fromEntries(saved))
    }).catch(onError)
    return pendingWrite
  }

  return { iconFor: (id: string) => icons.value.get(id) ?? 'cup', setIcon }
}
