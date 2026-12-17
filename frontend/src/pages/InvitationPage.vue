<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError } from '@/api/client'
import { invitationApi, type InvitationDetails, type InvitationProof } from '@/api/invitations'
import TotpChallenge from '@/components/TotpChallenge.vue'
import { totpCopy } from '@/components/totpCopy'
import { confirmationFor, type LegalDocument } from '@/api/legalDocuments'
import { useLocaleStore } from '@/stores/locale'
import type { SupportedLanguage } from '@/types/api'

type Copy = { title: string; detail: string; loading: string; password: string; confirm: string; accept: string; submit: string; invalid: string; mismatch: string; required: string; stale: string; failed: string; done: string; revision: string; documentLanguage: string; retry: string }
const copy: Record<SupportedLanguage, Copy> = {
  ru: { title: 'Приглашение в worta', detail: 'До активации ознакомьтесь с условиями использования и подтвердите каждую обязательную редакцию.', loading: 'Загружаем действующие условия…', password: 'Новый пароль (не менее 15 символов)', confirm: 'Повторите пароль', accept: 'Я ознакомился(-ась) и принимаю эту редакцию', submit: 'Принять условия и активировать аккаунт', invalid: 'Ссылка недействительна или срок её действия истёк.', mismatch: 'Пароли не совпадают.', required: 'Подтвердите каждый обязательный документ.', stale: 'Редакция условий изменилась. Ознакомьтесь с обновлённым текстом и подтвердите его заново.', failed: 'Не удалось принять приглашение. Данные не изменены. Повторите попытку.', done: 'Условия приняты, пароль создан. Аккаунт готов к входу в worta.', revision: 'Редакция', documentLanguage: 'Язык документа', retry: 'Повторить загрузку' },
  en: { title: 'worta invitation', detail: 'Before activation, review the terms of use and confirm every required version.', loading: 'Loading current terms…', password: 'New password (at least 15 characters)', confirm: 'Repeat password', accept: 'I have read and accept this version', submit: 'Accept terms and activate account', invalid: 'This link is invalid or has expired.', mismatch: 'Passwords do not match.', required: 'Confirm every required document.', stale: 'The terms changed. Review the updated text and confirm it again.', failed: 'Could not accept the invitation. Nothing was changed; try again.', done: 'Terms accepted and password set. The account can now sign in to the test Web client.', revision: 'Revision', documentLanguage: 'Document language', retry: 'Try loading again' },
  es: { title: 'Invitación a worta', detail: 'Antes de activar la cuenta, revisa las condiciones de uso y confirma cada versión obligatoria.', loading: 'Cargando las condiciones vigentes…', password: 'Nueva contraseña (al menos 15 caracteres)', confirm: 'Repite la contraseña', accept: 'He leído y acepto esta versión', submit: 'Aceptar y activar la cuenta', invalid: 'Este enlace no es válido o ha caducado.', mismatch: 'Las contraseñas no coinciden.', required: 'Confirma todos los documentos obligatorios.', stale: 'Las condiciones han cambiado. Revisa el texto actualizado y confírmalo de nuevo.', failed: 'No se pudo aceptar la invitación. No se modificó nada; inténtalo de nuevo.', done: 'Condiciones aceptadas y contraseña establecida. Ya puedes entrar en el cliente Web de prueba.', revision: 'Revisión', documentLanguage: 'Idioma del documento', retry: 'Volver a cargar' },
  de: { title: 'worta-Einladung', detail: 'Lies vor der Aktivierung die Nutzungsbedingungen und bestätige jede erforderliche Fassung.', loading: 'Aktuelle Bedingungen werden geladen…', password: 'Neues Passwort (mindestens 15 Zeichen)', confirm: 'Passwort wiederholen', accept: 'Ich habe diese Fassung gelesen und akzeptiere sie', submit: 'Bedingungen akzeptieren und Konto aktivieren', invalid: 'Dieser Link ist ungültig oder abgelaufen.', mismatch: 'Die Passwörter stimmen nicht überein.', required: 'Bestätige jedes erforderliche Dokument.', stale: 'Die Bedingungen wurden geändert. Lies den aktualisierten Text und bestätige ihn erneut.', failed: 'Die Einladung konnte nicht angenommen werden. Es wurde nichts geändert; versuche es erneut.', done: 'Bedingungen akzeptiert und Passwort festgelegt. Das Konto kann sich jetzt im Test-Webclient anmelden.', revision: 'Fassung', documentLanguage: 'Dokumentsprache', retry: 'Erneut laden' },
  fr: { title: 'Invitation worta', detail: 'Avant l’activation, consultez les conditions d’utilisation et confirmez chaque version obligatoire.', loading: 'Chargement des conditions en vigueur…', password: 'Nouveau mot de passe (15 caractères minimum)', confirm: 'Répétez le mot de passe', accept: 'J’ai lu et j’accepte cette version', submit: 'Accepter et activer le compte', invalid: 'Ce lien est invalide ou a expiré.', mismatch: 'Les mots de passe ne correspondent pas.', required: 'Confirmez chaque document obligatoire.', stale: 'Les conditions ont changé. Consultez le texte mis à jour et confirmez-le à nouveau.', failed: 'Impossible d’accepter l’invitation. Aucune donnée n’a été modifiée ; réessayez.', done: 'Conditions acceptées et mot de passe défini. Le compte peut se connecter au client Web de test.', revision: 'Version', documentLanguage: 'Langue du document', retry: 'Recharger' },
  pt_BR: { title: 'Convite para worta', detail: 'Antes da ativação, leia os termos de uso e confirme cada versão obrigatória.', loading: 'Carregando os termos atuais…', password: 'Nova senha (pelo menos 15 caracteres)', confirm: 'Repita a senha', accept: 'Li e aceito esta versão', submit: 'Aceitar e ativar a conta', invalid: 'Este link é inválido ou expirou.', mismatch: 'As senhas não coincidem.', required: 'Confirme todos os documentos obrigatórios.', stale: 'Os termos mudaram. Leia o texto atualizado e confirme novamente.', failed: 'Não foi possível aceitar o convite. Nada foi alterado; tente novamente.', done: 'Termos aceitos e senha definida. A conta já pode entrar no cliente Web de teste.', revision: 'Revisão', documentLanguage: 'Idioma do documento', retry: 'Carregar novamente' },
}

const locale = useLocaleStore()
const invitationLabels = {
  ru: { welcome: 'Добро пожаловать в worta', create: 'Создайте аккаунт', username: 'Логин', choose: 'Выберите логин для входа в worta.', fixed: 'Логин уже указан в приглашении.', taken: 'Этот логин недоступен. Выберите другой.', free: 'Логин свободен', checking: 'Проверяем логин…', capacity: 'Нет свободных мест. Обратитесь к администратору.', next: 'При входе дождитесь следующего кода в приложении.' },
  en: { welcome: 'Welcome to worta', create: 'Create your account', username: 'Username', choose: 'Choose a username to sign in to worta.', fixed: 'Your invitation includes a username.', taken: 'This username is unavailable. Choose another.', free: 'Username available', checking: 'Checking username…', capacity: 'No spaces are available. Contact an administrator.', next: 'Wait for the next authenticator code before signing in.' },
  es: { welcome: 'Te damos la bienvenida a worta', create: 'Crea tu cuenta', username: 'Nombre de usuario', choose: 'Elige un nombre de usuario para acceder a worta.', fixed: 'Tu invitación ya incluye un nombre de usuario.', taken: 'Este nombre no está disponible. Elige otro.', free: 'Nombre disponible', checking: 'Comprobando el nombre…', capacity: 'No hay plazas. Contacta con el administrador.', next: 'Espera al siguiente código de la aplicación para iniciar sesión.' },
  de: { welcome: 'Willkommen bei worta', create: 'Konto erstellen', username: 'Benutzername', choose: 'Wähle einen Benutzernamen für worta.', fixed: 'Deine Einladung enthält bereits einen Benutzernamen.', taken: 'Dieser Benutzername ist nicht verfügbar. Wähle einen anderen.', free: 'Benutzername verfügbar', checking: 'Benutzername wird geprüft…', capacity: 'Keine Plätze verfügbar. Wende dich an den Administrator.', next: 'Warte vor der Anmeldung auf den nächsten Code in der App.' },
  fr: { welcome: 'Bienvenue sur worta', create: 'Créez votre compte', username: 'Identifiant', choose: 'Choisissez un identifiant pour vous connecter à worta.', fixed: 'Votre invitation contient déjà un identifiant.', taken: 'Cet identifiant est indisponible. Choisissez-en un autre.', free: 'Identifiant disponible', checking: 'Vérification de l’identifiant…', capacity: 'Aucune place disponible. Contactez un administrateur.', next: 'Attendez le code suivant dans l’application avant de vous connecter.' },
  pt_BR: { welcome: 'Boas-vindas ao worta', create: 'Crie sua conta', username: 'Nome de usuário', choose: 'Escolha um nome de usuário para entrar no worta.', fixed: 'Seu convite já inclui um nome de usuário.', taken: 'Este nome não está disponível. Escolha outro.', free: 'Nome de usuário disponível', checking: 'Verificando o nome…', capacity: 'Não há vagas. Fale com um administrador.', next: 'Aguarde o próximo código no aplicativo antes de entrar.' },
} satisfies Record<SupportedLanguage, Record<string, string>>
const labels = computed(() => invitationLabels[locale.language])
const otpWords = computed(() => totpCopy[locale.language])
const email = ref('')
const username = ref('')
const chooseName = ref(false)
const availability = ref<'free' | 'taken' | 'checking' | null>(null)
const totp = ref<InvitationDetails['totp']>()
const enrolled = ref(false)
const code = ref('')
const ready = computed(() => (!chooseName.value || (username.value.trim() && availability.value !== 'taken'))
  && (!totp.value || /^[0-9]{6}$/.test(code.value)))
const words = computed(() => copy[locale.language])
const passwordInput = ref<HTMLInputElement | null>(null)
const confirmInput = ref<HTMLInputElement | null>(null)
const busy = ref(false)
const loading = ref(false)
const complete = ref(false)
const hasInvitation = ref(false)
const loadFailed = ref(false)
const documents = ref<LegalDocument[]>([])
const confirmed = ref<Record<string, boolean>>({})
const error = ref('')
let invitationToken: string | null = null

// Only an active invitation can query a login. Availability is a hint, and
// the server rechecks the claim under its namespace lock during acceptance.
watch([username, chooseName], ([name, choose], _, cleanup) => {
  availability.value = null
  if (!choose || !name.trim()) return
  let current = true
  const timer = setTimeout(async () => {
    if (!invitationToken || busy.value) return
    availability.value = 'checking'
    try {
      const { available } = await invitationApi.available(invitationToken, name.trim())
      if (current) availability.value = available ? 'free' : 'taken'
    } catch {
      if (current) availability.value = null
    }
  }, 400)
  cleanup(() => { current = false; clearTimeout(timer) })
})

const mandatory = computed(() => documents.value.filter(document => document.mandatory))
const allConfirmed = computed(() => mandatory.value.length > 0
  && mandatory.value.every(document => confirmed.value[document.document_id] === true))

async function loadDocuments(stale = false): Promise<void> {
  if (!invitationToken) return
  loading.value = true
  loadFailed.value = false
  error.value = stale ? words.value.stale : ''
  confirmed.value = {}
  documents.value = []
  totp.value = null
  try {
    const status = await invitationApi.documents(invitationToken, locale.language)
    if (!invitationToken) return
    if (status.admin_level && (!status.totp?.challenge || !status.totp.uri)) {
      loadFailed.value = true
      error.value = otpWords.value.totp_unavailable
      return
    }
    email.value = status.email ?? ''
    chooseName.value = status.username === null
    if (!chooseName.value) username.value = status.username ?? ''
    totp.value = status.totp
    code.value = ''
    documents.value = status.documents
  } catch (cause) {
    documents.value = []
    if (cause instanceof ApiError && cause.code === 'totp_limited') {
      loadFailed.value = true
      error.value = otpWords.value.totp_limited
    } else if (cause instanceof ApiError && cause.status === 0) {
      loadFailed.value = true
      error.value = words.value.failed
    } else {
      invitationToken = null
      hasInvitation.value = false
      error.value = words.value.invalid
    }
  } finally { loading.value = false }
}

onMounted(() => {
  invitationToken = new URLSearchParams(window.location.hash.slice(1)).get('token')
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  hasInvitation.value = Boolean(invitationToken)
  if (!invitationToken) error.value = words.value.invalid
  else void loadDocuments()
})
onBeforeUnmount(() => {
  invitationToken = null
  totp.value = null
  code.value = ''
  if (passwordInput.value) passwordInput.value.value = ''
  if (confirmInput.value) confirmInput.value.value = ''
})

async function submit(): Promise<void> {
  if (busy.value || !invitationToken || !ready.value || !passwordInput.value || !confirmInput.value) return
  if (!allConfirmed.value) { error.value = words.value.required; return }
  const password = passwordInput.value.value
  const confirmation = confirmInput.value.value
  passwordInput.value.value = ''
  confirmInput.value.value = ''
  if (password !== confirmation) { error.value = words.value.mismatch; return }
  busy.value = true
  error.value = ''
  try {
    const proof: InvitationProof = {}
    if (chooseName.value) proof.username = username.value.trim()
    if (totp.value) {
      proof.challenge = totp.value.challenge
      proof.code = code.value
      code.value = ''
    }
    const accepted = await invitationApi.accept(
      invitationToken, password, locale.language, mandatory.value.map(confirmationFor), proof,
    )
    username.value = accepted.username
    enrolled.value = !!totp.value
    totp.value = null
    invitationToken = null
    hasInvitation.value = false
    complete.value = true
  } catch (cause) {
    if (cause instanceof ApiError && cause.code === 'legal_document_version_changed') await loadDocuments(true)
    else if (cause instanceof ApiError && ['username_unavailable', 'username_reserved', 'username_invalid'].includes(cause.code)) {
      availability.value = 'taken'
    } else if (cause instanceof ApiError && cause.code === 'capacity_reached') error.value = labels.value.capacity
    else if (cause instanceof ApiError && cause.code === 'invalid_or_expired_invitation') {
      hasInvitation.value = false
      invitationToken = null
      totp.value = null
      error.value = words.value.invalid
    } else if (cause instanceof ApiError && cause.code === 'totp_invalid') error.value = otpWords.value.totp_invalid
    else if (cause instanceof ApiError && (cause.code === 'totp_expired' || cause.code === 'totp_limited' || cause.code === 'totp_unavailable')) {
      error.value = otpWords.value[cause.code]
      totp.value = null
      documents.value = []
      loadFailed.value = true
    } else error.value = words.value.failed
  } finally { busy.value = false }
}
</script>

<template>
  <main class="ion-page invitation-page">
    <section class="invite-panel">
      <aside class="invite-brand">
        <div class="invite-logo"><img src="/icons/icon-192.webp" alt="" width="38" height="38" />worta</div>
        <h1>{{ labels.welcome }}</h1>
        <p>{{ words.title }}</p>
        <strong v-if="email" class="invite-recipient">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
            <rect x="2" y="5" width="20" height="14" rx="2"/><path d="m3 6 9 7 9-7"/>
          </svg>
          {{ email }}
        </strong>
        <svg class="invite-mountains" viewBox="0 0 480 340" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
           <defs>
            <linearGradient id="worta-invite-far" x2="0" y2="1"><stop stop-color="#b5daf6"/><stop offset="1" stop-color="#e0eaff"/></linearGradient>
            <linearGradient id="worta-invite-blue" x1="0" x2=".28" y1="0" y2="1"><stop stop-color="#62bcec"/><stop offset="1" stop-color="#274cbb"/></linearGradient>
            <linearGradient id="worta-invite-deep" x2=".2" y2="1"><stop stop-color="#3585da"/><stop offset="1" stop-color="#18377a"/></linearGradient>
            <linearGradient id="worta-invite-sun" x2="0" y2="1"><stop stop-color="#ffdf73"/><stop offset="1" stop-color="#ffb132"/></linearGradient>
           </defs>
           <circle cx="245" cy="152" r="115" fill="#ffedac" opacity=".22"/><circle cx="245" cy="152" r="92" fill="#ffedac" opacity=".37"/><circle cx="245" cy="152" r="69" fill="url(#worta-invite-sun)"/>
           <path d="M0 147L76 188L161 157L214 181L338 119L430 171L480 137V340H0Z" fill="url(#worta-invite-far)"/>
           <path d="M0 265L125 184L171 207L245 139L367 244L480 180V340H0Z" fill="#73b9e8"/>
           <path d="M0 247L117 214L192 242L355 194L480 267V340H0Z" fill="#4a80ce"/>
           <path d="M0 340L245 139L378 340Z" fill="url(#worta-invite-blue)"/><path d="M245 139L480 340H245Z" fill="url(#worta-invite-deep)"/>
           <path d="M245 139L203 174L245 340Z" fill="#82cef9" opacity=".48"/>
           <path d="M0 242L245 340H0Z M480 252L332 340H480Z" fill="#163a89" opacity=".75"/>
          </svg>
      </aside>
      <div class="invite-form">
        <p v-if="loading" role="status">{{ words.loading }}</p>
        <div v-else-if="complete" role="status">
          <h2>{{ username }}</h2>
          <p>{{ words.done }}</p>
          <p v-if="enrolled">{{ labels.next }}</p>
          <RouterLink class="nf-button" :to="{ name: enrolled ? 'admin-login' : 'web-login' }">
            {{ locale.translate('Войти в облачный аккаунт') }}
          </RouterLink>
        </div>
        <template v-if="!documents.length && !complete && !loading">
          <p v-if="error" role="alert">{{ error }}</p>
          <button v-if="hasInvitation && loadFailed" class="nf-button" type="button" @click="loadDocuments()">{{ words.retry }}</button>
        </template>
        <form v-if="hasInvitation && !complete && !loading && documents.length" @submit.prevent="submit">
          <h2>{{ labels.create }}</h2>
          <template v-if="chooseName || username">
            <p class="invite-hint">{{ chooseName ? labels.choose : labels.fixed }}</p>
            <label>{{ labels.username }}
              <input v-model="username" type="text" name="username" required maxlength="128" autocomplete="username"
                :readonly="!chooseName" :disabled="busy" spellcheck="false"
                :aria-invalid="availability === 'taken'" aria-describedby="invitation-name-state" />
            </label>
            <p id="invitation-name-state" role="status" :class="availability">
              {{ availability ? labels[availability] : '' }}
            </p>
          </template>
          <label>{{ words.password }}
            <input ref="passwordInput" type="password" autocomplete="new-password" minlength="15" maxlength="1024" :disabled="busy" required />
          </label>
          <label>{{ words.confirm }}
            <input ref="confirmInput" type="password" autocomplete="new-password" minlength="15" maxlength="1024" :disabled="busy" required />
          </label>
          <section v-if="totp" class="invite-factor">
            <h3>{{ otpWords.setup }}</h3>
            <TotpChallenge v-model="code" :uri="totp.uri" :disabled="busy" />
          </section>
          <p class="invite-hint">{{ words.detail }}</p>
          <article v-for="document in documents" :key="`${document.document_id}:${document.revision}:${document.language}`" class="legal-document">
            <details>
              <summary>{{ document.title }}</summary>
              <p class="legal-document__meta">{{ words.revision }} · {{ document.revision }} · {{ words.documentLanguage }} · {{ document.language }}</p>
              <div class="legal-document__content">{{ document.content }}</div>
            </details>
            <label v-if="document.mandatory" class="legal-document__confirmation">
              <input v-model="confirmed[document.document_id]" type="checkbox" :disabled="busy" />
              {{ words.accept }}
            </label>
          </article>
          <p v-if="error" role="alert">{{ error }}</p>
          <button class="nf-button" type="submit" :disabled="busy || !allConfirmed || !ready">
            {{ words.submit }}
          </button>
        </form>
      </div>
    </section>
  </main>
</template>

<style scoped>
.invitation-page {
  display: block; height: 100%; overflow: auto; box-sizing: border-box;
  background: var(--nf-color-canvas); color: var(--nf-color-text);
  padding: max(1rem, 6vh) clamp(.75rem, 3vw, 2rem);
}
.invite-panel {
  width: min(58rem, 100%); margin: 0 auto; display: grid;
  grid-template-columns: minmax(0, .94fr) minmax(0, 1.06fr);
  border-radius: 1.375rem; overflow: hidden; background: var(--nf-color-surface);
  border: 1px solid var(--nf-color-border); box-shadow: 0 7px 28px #1429620a;
}
.invite-brand {
  position: relative; isolation: isolate; overflow: hidden; padding: 2rem 2rem 17rem;
  background: linear-gradient(155deg, color-mix(in srgb, #69c9ff 19%, var(--nf-color-surface)),
    color-mix(in srgb, #7397fb 18%, var(--nf-color-surface)));
}
.invite-logo, .invite-recipient { display: flex; align-items: center; gap: .5rem; }
.invite-logo { font-size: 1.7rem; font-weight: 700; letter-spacing: -.05em; }
.invite-logo img { border-radius: 20%; }
.invite-brand h1 { font-size: clamp(1.7rem, 3.2vw, 2.2rem); margin: 2.5rem 0 0; line-height: 1.14; letter-spacing: -.04em; }
.invite-recipient { font-size: .9rem; font-weight: 550; overflow-wrap: anywhere; }
.invite-recipient svg { flex: none; }
.invite-mountains { width: 100%; height: auto; position: absolute; bottom: 0; right: 0; z-index: -1; }
.invite-form { align-self: center; min-width: 0; padding: 2rem clamp(1.5rem, 4vw, 2.7rem); overflow-wrap: anywhere; }
.invite-form form { display: grid; gap: .95rem; grid-template-columns: minmax(0, 1fr); }
.invite-form label { display: grid; gap: .45rem; min-width: 0; font-size: .875rem; font-weight: 560; }
.invite-form input:not([type="checkbox"]) {
  width: 100%; min-width: 0; min-height: 2.65rem; padding: .6rem .8rem; box-sizing: border-box;
  font: inherit; font-size: 1rem; font-weight: 400; color: var(--nf-color-text); background: var(--nf-color-surface);
  border: 1px solid var(--nf-color-border); border-radius: .6rem;
}
.invite-form input:focus-visible { outline: 2px solid var(--nf-color-primary); outline-offset: 2px; }
.invite-form h2 { font-size: 1.45rem; margin: 0; letter-spacing: -.035em; }
.invite-form h3 { font-size: 1.1rem; margin: 0 0 .65rem; }
.invite-form .nf-button { min-height: 2.75rem; white-space: normal; text-align: center; }
.invite-factor { border-block: 1px solid var(--nf-color-border); padding: 1rem 0; }
.invite-hint, .invite-brand p, .legal-document__meta, #invitation-name-state {
  color: var(--nf-color-text-muted); font-size: .875rem; line-height: 1.5;
}
.invite-hint, #invitation-name-state, [role="alert"] { margin: 0; }
#invitation-name-state { margin: -.65rem 0 0; font-size: .8125rem; }
#invitation-name-state:empty { display: none; }
#invitation-name-state.free { color: var(--nf-color-success, #16866c); }
#invitation-name-state.taken, [role="alert"] { color: var(--nf-color-danger, #bf4141); }
.legal-document summary { color: var(--nf-color-primary); cursor: pointer; font-size: .9rem; font-weight: 550; }
.legal-document__meta { font-size: .8rem; }
.legal-document__content { white-space: pre-line; font-size: .9rem; line-height: 1.55; }
.invite-form .legal-document__confirmation { grid-template-columns: auto 1fr; align-items: start; margin-top: .75rem; font-weight: 400; }
.legal-document__confirmation input { margin: 0; width: 1.1rem; height: 1.1rem; accent-color: var(--nf-color-primary); }
@media (max-width: 740px) {
  .invitation-page { padding-block: 1rem; }
  .invite-panel { grid-template-columns: minmax(0, 1fr); }
  .invite-brand, .invite-form { padding: 1.25rem; }
  .invite-logo { font-size: 1.25rem; }
  .invite-logo img { width: 1.75rem; height: 1.75rem; }
  .invite-brand h1 { margin-top: .9rem; font-size: 1.4rem; }
  .invite-brand p { margin: .45rem 0; }
  .invite-mountains { width: 38%; max-height: 6rem; opacity: .3; mask-image: linear-gradient(90deg, transparent, #000 45%); }
  .invite-form h2 { font-size: 1.25rem; }
}
</style>
