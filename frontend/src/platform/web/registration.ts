import { onBeforeUnmount, onMounted, ref } from 'vue'
import { apiRequest } from '@/api/client'

export type RegistrationMode = 'closed' | 'open' | 'approval'
interface Policy { mode: RegistrationMode, registration_enabled: boolean, requires_approval: boolean }

export function useRegistrationMode() {
  const mode = ref<RegistrationMode | 'loading' | 'error'>('loading')
  let pending: AbortController | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  async function refresh() {
    if (pending) return
    const controller = new AbortController()
    pending = controller
    const timeout = setTimeout(() => controller.abort(), 6500)
    try {
      const policy = await apiRequest<Policy>('/api/v1/auth/registration', {
        cache: 'no-store', credentials: 'omit', signal: controller.signal,
      })
      mode.value = policy?.registration_enabled === true && (policy.mode === 'open' || policy.mode === 'approval')
        ? policy.mode : 'closed'
    } catch { mode.value = 'error' }
    finally { clearTimeout(timeout); pending = null }
  }
  function visible() { if (!document.hidden) void refresh() }
  onMounted(() => {
    void refresh()
    timer = setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('pageshow', visible)
  })
  onBeforeUnmount(() => {
    clearInterval(timer)
    pending?.abort()
    document.removeEventListener('visibilitychange', visible)
    window.removeEventListener('pageshow', visible)
  })
  return { mode, refresh }
}

const labels = {
  title: ['Регистрация', 'Sign up', 'Registro', 'Registrieren', 'Inscription', 'Cadastro'],
  review: ['После подтверждения почты заявка поступит администратору.', 'An administrator will review your request after you verify your email.', 'Un administrador revisará tu solicitud al confirmar tu correo.', 'Nach der E-Mail-Bestätigung prüft ein Administrator deinen Antrag.', 'Un administrateur examinera votre demande après validation de votre adresse.', 'Após a confirmação do e-mail, um administrador analisará sua solicitação.'],
  open: ['Подтвердите почту, чтобы получить доступ.', 'Verify your email to get access.', 'Confirma tu correo para acceder.', 'Bestätige deine E-Mail-Adresse, um Zugang zu erhalten.', 'Confirmez votre adresse pour obtenir l’accès.', 'Confirme seu e-mail para obter acesso.'],
  closed: ['Сейчас зарегистрироваться можно только по приглашению.', 'Registration is currently by invitation only.', 'Solo puedes registrarte por invitación.', 'Die Registrierung ist nur per Einladung möglich.', 'L’inscription se fait uniquement sur invitation.', 'O cadastro está disponível apenas por convite.'],
  username: ['Логин','Username','Nombre de usuario','Benutzername','Identifiant','Nome de usuário'],
  email: ['Электронная почта','Email','Correo electrónico','E-Mail','Adresse e-mail','E-mail'],
  password: ['Пароль от 15 символов','Password (15 characters minimum)','Contraseña de al menos 15 caracteres','Passwort mit mindestens 15 Zeichen','Mot de passe de 15 caractères minimum','Senha de pelo menos 15 caracteres'],
  repeat: ['Повторите пароль','Confirm password','Repite la contraseña','Passwort bestätigen','Confirmez le mot de passe','Repita a senha'],
  mismatch: ['Пароли не совпадают.','Passwords do not match.', 'Las contraseñas no coinciden.', 'Die Passwörter stimmen nicht überein.', 'Les mots de passe diffèrent.', 'As senhas não coincidem.'],
  submit: ['Зарегистрироваться','Sign up','Registrarme','Registrieren','Créer mon compte','Cadastrar'],
  apply: ['Подать заявку','Request access','Solicitar acceso','Zugang beantragen','Demander l’accès','Solicitar acesso'],
  verify: ['Подтвердить почту','Verify email','Confirmar correo','E-Mail bestätigen','Confirmer mon adresse','Confirmar e-mail'],
  sent: ['Если регистрация возможна, вы получите письмо со ссылкой для подтверждения. Ссылка действует 24 часа.', 'If registration is possible, you will receive a verification link valid for 24 hours.', 'Si es posible registrarte, recibirás un enlace válido durante 24 horas.', 'Wenn die Registrierung möglich ist, erhältst du einen 24 Stunden gültigen Link.', 'Si l’inscription est possible, vous recevrez un lien valable 24 heures.', 'Se o cadastro for possível, você receberá um link válido por 24 horas.'],
  resend: ['Запросить новое письмо','Request another email','Pedir otro correo','Neue E-Mail anfordern','Demander un autre e-mail','Solicitar outro e-mail'],
  invalid: ['Ссылка недействительна или устарела.','The link is invalid or expired.','Enlace incorrecto o caducado.','Link ungültig oder abgelaufen.','Lien invalide ou expiré.','Link inválido ou expirado.'],
  confirmed: ['Почта подтверждена. Теперь можно войти.', 'Email verified. You can now sign in.', 'Correo confirmado. Ya puedes entrar.', 'E-Mail bestätigt. Du kannst dich jetzt anmelden.', 'Adresse confirmée. Vous pouvez vous connecter.', 'E-mail confirmado. Você já pode entrar.'],
  pending: ['Почта подтверждена. Заявка ожидает одобрения администратора.', 'Email verified. Waiting for administrator approval.', 'Correo confirmado. Esperando aprobación.', 'E-Mail bestätigt. Die Genehmigung steht aus.', 'Adresse confirmée. En attente de validation.', 'E-mail confirmado. Aguardando aprovação.'],
  capacity: ['Почта подтверждена. Свободных мест пока нет.', 'Email verified. There are no places available.', 'Correo confirmado. No hay plazas disponibles.', 'E-Mail bestätigt. Keine Plätze verfügbar.', 'Adresse confirmée. Aucune place disponible.', 'E-mail confirmado. Não há vagas disponíveis.'],
  unavailable: ['Сервис временно недоступен. Повторите попытку позже.', 'Service unavailable. Try again later.', 'Servicio no disponible. Inténtalo más tarde.', 'Dienst nicht verfügbar. Versuche es später erneut.', 'Service indisponible. Réessayez plus tard.', 'Serviço indisponível. Tente mais tarde.'],
  name: ['Выберите другой логин', 'Choose another username', 'Elige otro nombre de usuario', 'Wähle einen anderen Benutzernamen', 'Choisissez un autre identifiant', 'Escolha outro nome de usuário'],
  terms: [
    'регистрируясь, вы соглашаетесь с Политикой обработки персональных и принимаете Пользовательское соглашение',
    'By signing up, you agree to the Personal Data Processing Policy and accept the User Agreement.',
    'Al registrarte, das tu conformidad a la Política de tratamiento de datos personales y aceptas el Acuerdo de usuario.',
    'Mit der Registrierung stimmst du der Richtlinie zur Verarbeitung personenbezogener Daten zu und akzeptierst die Nutzungsvereinbarung.',
    'En vous inscrivant, vous approuvez la Politique de traitement des données personnelles et acceptez le Contrat d’utilisation.',
    'Ao se cadastrar, você concorda com a Política de Tratamento de Dados Pessoais e aceita o Contrato do Usuário.',
  ],
  retry: ['Повторить','Try again','Reintentar','Erneut versuchen','Réessayer','Tentar novamente'],
  login: ['Войти','Sign in','Iniciar sesión','Anmelden','Se connecter','Entrar'],
  error: ['Проверьте логин, почту и пароль.', 'Check your username, email and password.', 'Comprueba tu usuario, correo y contraseña.', 'Überprüfe Benutzername, E-Mail und Passwort.', 'Vérifiez votre identifiant, votre adresse et votre mot de passe.', 'Confira nome, e-mail e senha.'],
} as const
export function registrationWords(language: string) {
  const index = Math.max(0, ['ru','en','es','de','fr','pt_BR'].indexOf(language))
  return Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, value[index]])) as Record<keyof typeof labels, string>
}
