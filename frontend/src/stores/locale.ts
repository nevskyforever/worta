import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { contentApi } from '@/api/content'
import type { SupportedLanguage, UnitCode } from '@/types/api'
import { initialLanguage, LANGUAGE_KEY } from '../i18n/language'

export { isSupportedLanguage, SUPPORTED_LANGUAGES } from '../i18n/language'

const PROJECT_UNIT_FORMS: Record<UnitCode, readonly [string, string, string]> = {
  symbols: ['символ', 'символа', 'символов'],
  A4: ['лист A4', 'листа A4', 'листов A4'],
  author_list: ['авторский лист', 'авторских листа', 'авторских листов'],
  ficbook_pages: ['страница Ficbook', 'страницы Ficbook', 'страниц Ficbook'],
}

function russianUnitFormIndex(value: number): 0 | 1 | 2 {
  const absoluteValue = Math.abs(value)
  if (!Number.isFinite(absoluteValue)) return 2
  const roundedValue = Number.isInteger(absoluteValue)
    ? absoluteValue
    : Math.ceil(absoluteValue)
  const lastDigit = roundedValue % 10
  const lastTwoDigits = roundedValue % 100
  if (lastDigit === 1 && lastTwoDigits !== 11) return 0
  if (lastDigit >= 2 && lastDigit <= 4 && (lastTwoDigits < 10 || lastTwoDigits >= 20)) {
    return 1
  }
  return 2
}

export const useLocaleStore = defineStore('locale', () => {
  const language = ref<SupportedLanguage>(initialLanguage())
  const messages = ref<Record<string, string>>({})
  const loading = ref(false)
  const loadFailed = ref(false)
  let requestSequence = 0

  const localeTag = computed(() => (language.value === 'pt_BR' ? 'pt-BR' : language.value))

  function translate(source: string, parameters: Record<string, string | number> = {}): string {
    const template = language.value === 'ru' ? source : (messages.value[source] ?? source)
    return template.replace(/\{(\w+)\}/g, (placeholder, key: string) => {
      const value = parameters[key]
      return value === undefined ? placeholder : String(value)
    })
  }

  async function setLanguage(value: SupportedLanguage): Promise<void> {
    language.value = value
    document.documentElement.lang = localeTag.value
    try {
      window.localStorage.setItem(LANGUAGE_KEY, value)
    } catch {
      // The selected language still applies until this webview closes.
    }

    const sequence = ++requestSequence
    loadFailed.value = false
    if (value === 'ru') {
      messages.value = {}
      loading.value = false
      return
    }

    loading.value = true
    try {
      const catalog = await contentApi.locale(value)
      if (sequence === requestSequence) messages.value = catalog
    } catch {
      if (sequence === requestSequence) {
        messages.value = {}
        loadFailed.value = true
      }
    } finally {
      if (sequence === requestSequence) loading.value = false
    }
  }

  async function initialize(): Promise<void> {
    await setLanguage(language.value)
  }

  function formatNumber(value: number, maximumFractionDigits = 1): string {
    return new Intl.NumberFormat(localeTag.value, { maximumFractionDigits }).format(value)
  }

  function formatUnit(unit: UnitCode, value: number): string {
    const forms = PROJECT_UNIT_FORMS[unit]
    const formIndex = language.value === 'ru'
      ? russianUnitFormIndex(value)
      : Math.abs(value) === 1 ? 0 : 2
    return translate(forms[formIndex])
  }

  function formatDate(value: string | null): string {
    if (!value) return translate('Без срока')
    const date = new Date(`${value.slice(0, 10)}T00:00:00`)
    if (Number.isNaN(date.getTime())) return value
    return new Intl.DateTimeFormat(localeTag.value, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(date)
  }

  return {
    language,
    messages,
    loading,
    loadFailed,
    localeTag,
    translate,
    setLanguage,
    initialize,
    formatNumber,
    formatUnit,
    formatDate,
  }
})
