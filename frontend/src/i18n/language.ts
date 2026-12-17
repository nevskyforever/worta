import type { SupportedLanguage } from '@/types/api'

export const LANGUAGE_KEY = 'nfprogress.language'

export const SUPPORTED_LANGUAGES: ReadonlyArray<{
  code: SupportedLanguage
  displayName: string
}> = [
  { code: 'ru', displayName: 'Русский' },
  { code: 'en', displayName: 'English' },
  { code: 'es', displayName: 'Español' },
  { code: 'de', displayName: 'Deutsch' },
  { code: 'fr', displayName: 'Français' },
  { code: 'pt_BR', displayName: 'Português (Brasil)' },
]

const SUPPORTED_CODES = new Set<SupportedLanguage>(
  SUPPORTED_LANGUAGES.map(({ code }) => code),
)

export function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return typeof value === 'string' && SUPPORTED_CODES.has(value as SupportedLanguage)
}

function normalizeLanguage(value: string | null | undefined): SupportedLanguage | null {
  if (!value) return null
  const normalized = value.replace('-', '_')
  if (SUPPORTED_CODES.has(normalized as SupportedLanguage)) {
    return normalized as SupportedLanguage
  }
  const primary = normalized.split('_')[0]?.toLowerCase()
  if (primary === 'pt') return 'pt_BR'
  if (primary && SUPPORTED_CODES.has(primary as SupportedLanguage)) {
    return primary as SupportedLanguage
  }
  return null
}

export function initialLanguage(): SupportedLanguage {
  try {
    const stored = normalizeLanguage(window.localStorage.getItem(LANGUAGE_KEY))
    if (stored) return stored
  } catch {
    // Fall through to the browser language.
  }
  return normalizeLanguage(navigator.language) ?? 'ru'
}
