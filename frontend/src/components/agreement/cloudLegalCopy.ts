import type { SupportedLanguage } from '@/types/api'

type Labels = Record<'user_agreement' | 'beta_terms' | 'link' | 'revision' | 'documentLanguage', string>

export const cloudLegalCopy = {
  ru: {
    link: 'Политика обработки персональных данных и условия использования',
    revision: 'Редакция', documentLanguage: 'Язык документа',
    user_agreement: 'Я принимаю пользовательское соглашение',
    beta_terms: 'Я принимаю условия тестирования',
  },
  en: {
    link: 'Privacy policy and terms of use',
    revision: 'Revision', documentLanguage: 'Document language',
    user_agreement: 'I accept the user agreement',
    beta_terms: 'I accept the testing terms',
  },
  es: {
    link: 'Política de privacidad y condiciones de uso',
    revision: 'Revisión', documentLanguage: 'Idioma del documento',
    user_agreement: 'Acepto el acuerdo de usuario',
    beta_terms: 'Acepto las condiciones de las pruebas',
  },
  de: {
    link: 'Datenschutzerklärung und Nutzungsbedingungen',
    revision: 'Fassung', documentLanguage: 'Dokumentsprache',
    user_agreement: 'Ich akzeptiere die Nutzungsvereinbarung',
    beta_terms: 'Ich akzeptiere die Testbedingungen',
  },
  fr: {
    link: 'Politique de confidentialité et conditions d’utilisation',
    revision: 'Version', documentLanguage: 'Langue du document',
    user_agreement: 'J’accepte le contrat d’utilisation',
    beta_terms: 'J’accepte les conditions des tests',
  },
  pt_BR: {
    link: 'Política de privacidade e termos de uso',
    revision: 'Revisão', documentLanguage: 'Idioma do documento',
    user_agreement: 'Aceito o contrato de usuário',
    beta_terms: 'Aceito os termos de teste',
  },
} satisfies Record<SupportedLanguage, Labels>
