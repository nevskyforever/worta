import { inject, ref, watch } from 'vue'
import { SQLiteSettingsRepository } from '@/infrastructure/sqlite/settingsRepository'
import { currentPlatform } from '@/platform/runtime'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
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

// Like theme and language, this is a device appearance preference. The web
// browser stores only opaque UI slots and a fixed palette, never reward names,
// account IDs, prices, counts or an offline copy of the game.
async function slot(scope: string, id: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([key, scope, id]))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return key + '.' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function useAwardAppearance(ids: () => string[], onError: () => void) {
  const icons = ref(new Map<string, AwardIcon>())
  const web = inject(webSettingsKey, null)
  const desktop = currentPlatform() === 'tauri'
  let revision = 0

  watch([() => web?.appearanceScope, ids], async ([scope, current], [previousScope]) => {
    const request = ++revision
    if (previousScope !== scope) icons.value.clear()
    try {
      await pendingWrite
      if (request !== revision) return
      if (desktop) {
        const saved = await sqlite.getAll()
        if (request === revision) icons.value = parse(saved[key])
      } else if (scope) {
        const pairs = await Promise.all(current.map(async id => [id, localStorage.getItem(await slot(scope, id))]))
        if (request === revision) icons.value = parse(Object.fromEntries(pairs))
      }
    } catch {
      // An unavailable local preference must not prevent use of the awards.
      if (request === revision) onError()
    }
  }, { immediate: true })

  function setIcon(id: string, icon: AwardIcon) {
    const scope = web?.appearanceScope
    if (icon === 'cup') icons.value.delete(id)
    else icons.value.set(id, icon)
    ++revision
    pendingWrite = pendingWrite.then(async () => {
      if (desktop) {
        const saved = parse((await sqlite.getAll())[key])
        if (icon === 'cup') saved.delete(id)
        else saved.set(id, icon)
        await sqlite.set(key, Object.fromEntries(saved))
      } else if (scope) {
        const storageKey = await slot(scope, id)
        if (icon === 'cup') localStorage.removeItem(storageKey)
        else localStorage.setItem(storageKey, icon)
      }
    }).catch(onError)
    return pendingWrite
  }

  return { iconFor: (id: string) => icons.value.get(id) ?? 'cup', setIcon }
}
