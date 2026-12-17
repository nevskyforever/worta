import type { InjectionKey } from 'vue'

export const gameTabs = [
  { key: 'overview', label: 'Обзор' },
  { key: 'sessions', label: 'Сессии' },
  { key: 'challenges', label: 'Испытания' },
  { key: 'inventory', label: 'Инвентарь' },
  { key: 'shop', label: 'Магазин' },
  { key: 'growth', label: 'Развитие' },
  { key: 'cabinet', label: 'Кабинет' },
  { key: 'awards', label: 'Награды' },
  { key: 'bank', label: 'Банк' },
] as const
export type GameTab = typeof gameTabs[number]['key']
export const openGameTab: InjectionKey<(tab: GameTab) => void> = Symbol('openGameTab')

export function initialGameTab(available: readonly { key: GameTab }[] = gameTabs): GameTab {
  const saved = readSavedGameTab()
  return available.find(item => item.key === saved)?.key ?? 'overview'
}

export function readSavedGameTab(): string | null {
  try {
    return window.sessionStorage.getItem('nfprogress:game-tab')
  } catch {
    return null
  }
}

export function saveGameTab(value: string): void {
  try {
    window.sessionStorage.setItem('nfprogress:game-tab', value)
  } catch {
    // View state persistence is optional in restricted browser contexts.
  }
}
