// Keep this entry free of Vue, Ionic and application CSS. The HTML fallback
// must remain usable while the browser is fetching those resources.
import { initialLanguage } from './i18n/language'
import { initialTheme } from './theme/preference'
import type { SupportedLanguage } from './types/api'

const labels = {
  ru: ['Загрузка…', 'Не удалось загрузить приложение.', 'Повторить'],
  en: ['Loading…', 'Could not load the app.', 'Try again'],
  es: ['Cargando…', 'No se pudo cargar la aplicación.', 'Reintentar'],
  de: ['Wird geladen…', 'Die App konnte nicht geladen werden.', 'Erneut versuchen'],
  fr: ['Chargement…', 'Impossible de charger l’application.', 'Réessayer'],
  pt_BR: ['Carregando…', 'Não foi possível carregar o aplicativo.', 'Tentar novamente'],
} satisfies Record<SupportedLanguage, [string, string, string]>

async function start() {
  const screen = document.getElementById('worta-startup')!
  const status = screen.querySelector('p')!
  const retry = screen.querySelector('a')!
  const language = initialLanguage()
  const [loading, failed, again] = labels[language]
  screen.lang = language.replace('_', '-')
  screen.dataset.theme = initialTheme()
  status.textContent = loading
  retry.textContent = again
  retry.addEventListener('click', event => {
    event.preventDefault()
    window.location.reload()
  })

  try {
    const { bootstrap } = await import('./main')
    await bootstrap()
  } catch (error) {
    screen.dataset.error = 'true'
    status.textContent = failed
    throw error
  }
}

void start()
