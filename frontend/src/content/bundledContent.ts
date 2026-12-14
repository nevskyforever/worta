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
  return await helpCatalogs[`../i18n/generated/help/${language}.json`]?.() ?? []
}

export async function bundledAgreement(language: SupportedLanguage): Promise<AgreementContent> {
  const values = await bundledLocale(language)
  const source = Object.keys(values).find((key) => key.startsWith('<!DOCTYPE HTML')) ?? ''
  return {
    id: 'd6157bbe87d88dc1',
    language,
    html: language === 'ru' ? source : values[source] ?? source,
  }
}
