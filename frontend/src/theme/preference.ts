export const THEME_PREFERENCES = ['system', 'light', 'dark'] as const
export type ThemePreference = (typeof THEME_PREFERENCES)[number]

export function isThemePreference(value: unknown): value is ThemePreference {
  return (
    typeof value === 'string' &&
    THEME_PREFERENCES.includes(value as ThemePreference)
  )
}

export const THEME_KEY = 'nfprogress.theme'

export function initialTheme(): ThemePreference {
  try {
    const value = window.localStorage.getItem(THEME_KEY)
    if (isThemePreference(value)) {
      return value
    }
  } catch {
    // Storage can be unavailable in privacy-restricted webviews.
  }
  return 'system'
}
