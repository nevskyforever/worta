import type { SupportedLanguage } from '@/types/api'
import type { TotpProblem } from '@/api/totp'

type Copy = Record<TotpProblem, string> & {
  login: string
  setup: string
  scan: string
  manual: string
  enter: string
  otp: string
  verify: string
  cancel: string
  close: string
  wrong: string
}

export const totpCopy: Record<SupportedLanguage, Copy> = {
  ru: {
    login: 'Подтвердите вход', setup: 'Подключите двухфакторную защиту',
    scan: 'В Google Authenticator или другом приложении для одноразовых кодов отсканируйте QR-код. Никому не передавайте ключ.',
    manual: 'Показать ключ для ручного ввода', enter: 'Откройте приложение для одноразовых кодов и введите текущий код для worta.',
    otp: 'Код из приложения · 6 цифр', verify: 'Подтвердить', cancel: 'Отмена', close: 'Закрыть',
    totp_invalid: 'Код неверный или уже использован. Дождитесь следующего кода и повторите попытку.',
    totp_expired: 'Время подтверждения истекло. Начните вход заново.',
    totp_limited: 'Слишком много попыток. Повторите вход через 10 минут.',
    totp_unavailable: 'Не удалось проверить код. Обратитесь к владельцу сервиса.',
    wrong: 'Проверьте логин и пароль администратора.',
  },
  en: {
    login: 'Confirm sign-in', setup: 'Set up two-factor authentication',
    scan: 'Scan the QR code in Google Authenticator or another authenticator app. Keep the key private.',
    manual: 'Show key for manual entry', enter: 'Enter the current worta code from your authenticator app.',
    otp: 'Authenticator code · 6 digits', verify: 'Confirm', cancel: 'Cancel', close: 'Close',
    totp_invalid: 'Invalid or already used code. Wait for the next code and try again.',
    totp_expired: 'Verification expired. Start signing in again.',
    totp_limited: 'Too many attempts. Try signing in again in 10 minutes.',
    totp_unavailable: 'Unable to verify the code. Contact the service owner.',
    wrong: 'Check your administrator login and password.',
  },
  es: {
    login: 'Confirma el acceso', setup: 'Configura la autenticación en dos pasos',
    scan: 'Escanea el código QR con Google Authenticator u otra aplicación de autenticación. No compartas la clave.',
    manual: 'Mostrar clave para introducirla manualmente', enter: 'Introduce el código actual de worta que aparece en tu aplicación de autenticación.',
    otp: 'Código de la aplicación · 6 dígitos', verify: 'Confirmar', cancel: 'Cancelar', close: 'Cerrar',
    totp_invalid: 'El código no es válido o ya se ha usado. Espera al siguiente e inténtalo de nuevo.',
    totp_expired: 'La verificación ha caducado. Vuelve a iniciar sesión.',
    totp_limited: 'Demasiados intentos. Vuelve a iniciar sesión en 10 minutos.',
    totp_unavailable: 'No se pudo verificar el código. Contacta con el propietario del servicio.',
    wrong: 'Comprueba tu usuario y contraseña de administrador.',
  },
  de: {
    login: 'Anmeldung bestätigen', setup: 'Zwei-Faktor-Authentifizierung einrichten',
    scan: 'Scanne den QR-Code mit Google Authenticator oder einer anderen Authenticator-App. Halte den Schlüssel geheim.',
    manual: 'Schlüssel für manuelle Eingabe anzeigen', enter: 'Gib den aktuellen worta-Code aus deiner Authenticator-App ein.',
    otp: 'App-Code · 6 Ziffern', verify: 'Bestätigen', cancel: 'Abbrechen', close: 'Schließen',
    totp_invalid: 'Der Code ist ungültig oder bereits verwendet. Warte auf den nächsten Code und versuche es erneut.',
    totp_expired: 'Die Bestätigung ist abgelaufen. Melde dich erneut an.',
    totp_limited: 'Zu viele Versuche. Melde dich in 10 Minuten wieder an.',
    totp_unavailable: 'Der Code konnte nicht geprüft werden. Wende dich an den Betreiber des Dienstes.',
    wrong: 'Prüfe Benutzername und Passwort deines Administratorkontos.',
  },
  fr: {
    login: 'Confirmer la connexion', setup: 'Configurer l’authentification à deux facteurs',
    scan: 'Scannez le code QR avec Google Authenticator ou une autre application d’authentification. Gardez cette clé secrète.',
    manual: 'Afficher la clé de saisie manuelle', enter: 'Saisissez le code worta actuel de votre application d’authentification.',
    otp: 'Code de l’application · 6 chiffres', verify: 'Confirmer', cancel: 'Annuler', close: 'Fermer',
    totp_invalid: 'Code incorrect ou déjà utilisé. Attendez le code suivant et réessayez.',
    totp_expired: 'La vérification a expiré. Recommencez la connexion.',
    totp_limited: 'Trop de tentatives. Réessayez dans 10 minutes.',
    totp_unavailable: 'Impossible de vérifier le code. Contactez le propriétaire du service.',
    wrong: 'Vérifiez votre identifiant et votre mot de passe administrateur.',
  },
  pt_BR: {
    login: 'Confirme o acesso', setup: 'Configure a autenticação de dois fatores',
    scan: 'Leia o código QR com o Google Authenticator ou outro aplicativo de autenticação. Não compartilhe a chave.',
    manual: 'Mostrar chave para inserção manual', enter: 'Digite o código atual da worta no seu aplicativo de autenticação.',
    otp: 'Código do aplicativo · 6 dígitos', verify: 'Confirmar', cancel: 'Cancelar', close: 'Fechar',
    totp_invalid: 'Código inválido ou já utilizado. Aguarde o próximo código e tente novamente.',
    totp_expired: 'A verificação expirou. Inicie a sessão novamente.',
    totp_limited: 'Muitas tentativas. Tente entrar novamente em 10 minutos.',
    totp_unavailable: 'Não foi possível verificar o código. Contate o proprietário do serviço.',
    wrong: 'Confira o usuário e a senha de administrador.',
  },
}
