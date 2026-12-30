import { consentCopy } from '@/diagnostics/consentCopy'
import type { LanguageOption, SupportedLanguage } from '@/types/api'
import type { AgreementContent, HelpSection } from '@/types/content'

type LocaleCatalog = Record<string, string>
export const diagnosticsAgreementId = 'worta-desktop-2026-12-30.4'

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
      '<html><body>', '<h2>' + section.title + '</h2>', '<p>' + copy.help + '</p>',
      '<p>' + copy.journalWeb + ' ' + copy.journalDesktop + '</p>', manual,
    ].join('\n') }
  })
}

export async function bundledAgreement(language: SupportedLanguage): Promise<AgreementContent> {
  if (import.meta.env.VITE_WORTA_ERROR_REPORTS === '1') {
    const source = language === 'ru'
      ? await import('./desktopAgreement.choice.ru.html?raw')
      : await import('./desktopAgreement.choice.en.html?raw')
    return { id: diagnosticsAgreementId, language, html: source.default }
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
