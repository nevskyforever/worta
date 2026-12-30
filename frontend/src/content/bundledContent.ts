import { consentCopy } from '@/diagnostics/consentCopy'
import type { LanguageOption, SupportedLanguage } from '@/types/api'
import type { AgreementContent, HelpSection } from '@/types/content'

type LocaleCatalog = Record<string, string>

const localeCatalogs = import.meta.glob<LocaleCatalog>(
  '../i18n/generated/locales/*.json',
  { import: 'default' },
)
const helpCatalogs = import.meta.glob<HelpSection[]>(
  '../i18n/generated/help/*.json',
  { import: 'default' },
)

const languages: LanguageOption[] = [
  { code: 'ru', display_name: 'Русский' },
  { code: 'en', display_name: 'English' },
  { code: 'es', display_name: 'Español' },
  { code: 'de', display_name: 'Deutsch' },
  { code: 'fr', display_name: 'Français' },
  { code: 'pt_BR', display_name: 'Português (Brasil)' },
]

export function bundledLanguages(): LanguageOption[] {
  return languages.map((language) => ({ ...language }))
}

const loginErrors: Record<SupportedLanguage, string> = {
  ru: 'Неверный логин, адрес электронной почты или пароль.',
  en: 'Incorrect username, email address, or password.',
  es: 'El nombre de usuario, el correo electrónico o la contraseña son incorrectos.',
  de: 'Benutzername, E-Mail-Adresse oder Passwort ist falsch.',
  fr: 'Identifiant, adresse e-mail ou mot de passe incorrect.',
  pt_BR: 'Nome de usuário, e-mail ou senha incorretos.',
}

export async function bundledLocale(language: SupportedLanguage): Promise<LocaleCatalog> {
  const catalog = await localeCatalogs[`../i18n/generated/locales/${language}.json`]?.() ?? {}
  return { ...catalog, [loginErrors.ru]: loginErrors[language] }
}

export async function bundledHelp(language: SupportedLanguage): Promise<HelpSection[]> {
  const sections = await helpCatalogs[`../i18n/generated/help/${language}.json`]?.() ?? []
  if (import.meta.env.VITE_WORTA_ERROR_REPORTS !== '1') return sections
  // Only the Vue build with reporting enabled replaces the local-only introduction.
  // Keep the shared instructions for copying, exporting and clearing the log.
  const copy = consentCopy[language]
  return sections.map(section => {
    if (section.key !== 'application_diagnostics') return section
    const instructions = section.content.indexOf('<ol>')
    const manual = instructions >= 0 ? section.content.slice(instructions) : '</body></html>'
    return { ...section, content: [
      '<html><body>', '<h2>' + section.title + '</h2>', '<p>' + reportHelp[language] + '</p>',
      '<p>' + copy.journalWeb + ' ' + copy.journalDesktop + '</p>', manual,
    ].join('\n') }
  })
}

const reportHelp: Record<SupportedLanguage, string> = {
  ru: 'Откройте «Настройки» → «Диагностика». В поддерживаемых версиях выберите «Условия отправки». Краткие отчёты о новых ошибках отправляются только с вашего отдельного согласия. Здесь же можно отключить отправку. Полный журнал автоматически не отправляется. Для ручной проверки выполните следующие действия до перезагрузки вкладки.',
  en: 'Open Settings → Diagnostics. Where available, select Reporting terms. Brief reports about new errors are sent only with your separate consent. Turn reporting off here at any time. The full log is never uploaded automatically. To check it manually, follow these steps before reloading the tab.',
  es: 'Abre Ajustes → Diagnóstico y consulta las condiciones de envío si están disponibles. Solo se envían informes breves de errores nuevos con tu consentimiento específico. Puedes desactivar el envío aquí. El registro completo nunca se envía automáticamente. Para revisarlo, sigue estos pasos antes de recargar la pestaña.',
  de: 'Öffne Einstellungen → Diagnose und lies die Versandbedingungen, falls verfügbar. Kurzberichte zu neuen Fehlern werden nur mit deiner gesonderten Einwilligung gesendet. Hier kannst du den Versand ausschalten. Das vollständige Protokoll wird nie automatisch gesendet. Prüfe es vor dem Neuladen des Tabs wie folgt.',
  fr: 'Ouvrez Paramètres → Diagnostic et consultez les conditions d’envoi si elles sont disponibles. Les rapports succincts sur les nouvelles erreurs exigent votre consentement distinct. Vous pouvez désactiver l’envoi ici. Le journal complet n’est jamais transmis automatiquement. Pour le consulter, procédez comme suit avant de recharger l’onglet.',
  pt_BR: 'Abra Configurações → Diagnóstico e consulte as condições de envio, se disponíveis. Relatórios breves sobre novos erros só são enviados com seu consentimento específico. Você pode desativar o envio aqui. O registro completo nunca é enviado automaticamente. Para verificá-lo, siga estas etapas antes de recarregar a aba.',
}

export async function bundledAgreement(language: SupportedLanguage): Promise<AgreementContent> {
  if (import.meta.env.VITE_WORTA_ERROR_REPORTS === '1') {
    const source = language === 'ru'
      ? await import('./desktopAgreement.diagnostics.ru.html?raw')
      : await import('./desktopAgreement.diagnostics.en.html?raw')
    return { id: 'worta-desktop-2026-12-30.1', language, html: source.default }
  }
  const source = language === 'ru'
    ? await import('./desktopAgreement.ru.html?raw')
    : await import('./desktopAgreement.en.html?raw')
  return {
    id: 'worta-desktop-2026-12-20.2',
    language,
    html: source.default,
  }
}
