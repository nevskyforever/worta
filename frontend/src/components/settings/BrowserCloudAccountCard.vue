<script setup lang="ts">
import { compatibilityWarning } from '@/content/syncCompatibility'
import RecoveryKeyConfirmation from './RecoveryKeyConfirmation.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import { globalStreakView, projectStreakView } from '@/platform/web/streakView'
import { phoneLayout, useLayoutQuery } from '@/composables/useLayoutQuery'
import ProjectsHeader from "@/components/projects/ProjectsHeader.vue"
import { cardPercentage, compareProjects } from '@/core/projects/catalog'
import ProjectResults from '@/components/projects/ProjectResults.vue'
import ProjectToolbar from '@/components/projects/ProjectToolbar.vue'
import { useProjectPointerDrag } from '@/components/projects/useProjectPointerDrag'
import ContextActionMenu, { type ContextAction } from '@/components/ui/ContextActionMenu.vue'
import { IonIcon } from '@ionic/vue'
import WorkspaceSummaries from '@/components/projects/WorkspaceSummaries.vue'
import { todayIsoDate } from '@/utils/projectPlanning'
import GameHeader from '@/components/game/GameHeader.vue'
import TextsList from '@/components/documents/TextsList.vue'
import ProjectResourceHubPage from '@/pages/ProjectResourceHubPage.vue'
import FolderDialog from '@/components/projects/FolderDialog.vue'
import { catalogView, type CatalogEdit } from '@/platform/web/webCatalog'
import { sparklesOutline, searchOutline, folderOpenOutline, chevronForwardOutline, chevronDownOutline } from 'ionicons/icons'
import ProjectCardContent from '@/components/projects/ProjectCardContent.vue'
import { progressDisplay } from '@/cloud/progressTransition'
import { webWritingActivity, writingDate } from '@/platform/web/writingDay'
import { progressMicros } from '@/cloud/progressCodec'
import { progressPercentage } from '@/core/projects/calculations'
import type { GlobalStreakSummary, UnitCode } from '@/types/api'
import { RouterLink } from 'vue-router'
import WebRegistrationLink from './WebRegistrationLink.vue'
import CloudLegalReviewDialog from '@/components/agreement/CloudLegalReviewDialog.vue'
import { cloudLegalCopy } from '@/components/agreement/cloudLegalCopy'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
import { documentViewsKey, type DocumentViewState } from './documentViewState'
import type { SearchRecovery } from '@/search/web'
import { provide, inject, toRaw, computed, defineAsyncComponent, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { ApiError } from '@/api/client'
import { quotaExceeded } from '@/api/cloudStorage'
import { storageCopy } from '@/content/cloudStorage'
import { loginErrorMessage } from '@/api/userAuth'
import type { CloudProjectsResponse } from '@/api/cloudProjects'
import { confirmationFor } from '@/api/legalDocuments'
import { takeRestoreError } from '@/platform/web/webAccountSession'
import { KeyNotProvisionedError } from '@/auth/keyContext'
import { StaleAuthContextError } from '@/auth/userAuth'
import { CryptoError } from '@/crypto'
import { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import { BrowserCloudReadError, FolderRevisionConflict, type BrowserCloudProjectRead as CloudProjectMetadata } from '@/platform/web/cloudRead'
import { BrowserPersistenceError } from '@/platform/web/persistence'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { ProjectCreate, ProjectStatus, ProjectSort, SupportedLanguage } from '@/types/api'
import StatePanel from '@/components/ui/StatePanel.vue'

import { activityThreshold, showProjectStreak } from '@/core/progress/streakPreferences'
import ProjectCreateDialog from '@/components/projects/ProjectCreateDialog.vue'
import BrowserCloudProjectRead from './BrowserCloudProjectRead.vue'
import { manuscriptNames, manuscriptNamesKey } from '@/components/game/room/library'
const planOpen = ref(false)
const BrowserEncryptedWorkspace = defineAsyncComponent(() => import('./BrowserEncryptedWorkspace.vue'))
type Copy = { unlocked: string; badPassword: string; writerBusy: string; storageUnavailable: string; legalRequired: string; stale: string; onlineOnly: string; cloudProjects: string; refreshProjects: string; projectCount: string; noCloudProjects: string; projectIdsOnly: string; localWorkspace: string; connectionFailed: string; openCloudProject: string }
const copy: Record<SupportedLanguage, Copy> = {
  ru: { unlocked: 'Ключ шифрования разблокирован.', badPassword: 'Не удалось разблокировать ключ. Проверьте пароль шифрования.', writerBusy: 'Другая вкладка использует защищённое хранилище. Закройте её и повторите попытку.', storageUnavailable: 'Защищённое хранилище браузера недоступно.', legalRequired: 'Требуется принять действующие условия', stale: 'Редакция условий изменилась. Ознакомьтесь с новым текстом и подтвердите его заново.', onlineOnly: 'Web-версия требует подключения к серверу. Сервер хранит постоянные пользовательские данные; E2EE выполняется в браузере.', cloudProjects: 'Облачные проекты worta', refreshProjects: 'Обновить список', projectCount: 'Проектов на сервере: {count} из {limit}', noCloudProjects: 'На сервере пока нет облачных проектов.', projectIdsOnly: 'Сервер вернул только идентификаторы. После разблокировки можно открыть поддерживаемые заметки для чтения.', localWorkspace: 'Открыть локальные тестовые проекты (не синхронизированы)', connectionFailed: 'Не удалось получить список с сервера. Проверьте подключение и повторите попытку.', openCloudProject: 'Открыть облачный проект' },
  en: { unlocked: 'Encryption key unlocked.', badPassword: 'Could not unlock the key. Check the encryption password.', writerBusy: 'Another tab is using secure storage. Close it and try again.', storageUnavailable: 'Secure browser storage is unavailable.', legalRequired: 'Current terms must be accepted', stale: 'The terms changed. Review the new text and confirm it again.', onlineOnly: 'Web requires a server connection. The server stores persistent user data; E2EE runs in this browser.', cloudProjects: 'worta cloud projects', refreshProjects: 'Refresh list', projectCount: 'Server projects: {count} of {limit}', noCloudProjects: 'There are no cloud projects on the server yet.', projectIdsOnly: 'The server returns identifiers only. Unlock to read supported notes.', localWorkspace: 'Open local test projects (not synced)', connectionFailed: 'Could not load the server list. Check your connection and try again.', openCloudProject: 'Open cloud project' },
  es: { unlocked: 'Clave de cifrado desbloqueada.', badPassword: 'No se pudo desbloquear la clave. Comprueba la contraseña de cifrado.', writerBusy: 'Otra pestaña está usando el almacenamiento seguro. Ciérrala e inténtalo de nuevo.', storageUnavailable: 'El almacenamiento seguro del navegador no está disponible.', legalRequired: 'Debes aceptar las condiciones vigentes', stale: 'Las condiciones han cambiado. Revisa el texto nuevo y confírmalo otra vez.', onlineOnly: 'La Web requiere conexión al servidor. El servidor guarda los datos; E2EE se ejecuta en este navegador.', cloudProjects: 'Proyectos en la nube de worta', refreshProjects: 'Actualizar lista', projectCount: 'Proyectos en el servidor: {count} de {limit}', noCloudProjects: 'Aún no hay proyectos en la nube.', projectIdsOnly: 'El servidor solo devuelve identificadores. Desbloquea para leer las notas compatibles.', localWorkspace: 'Abrir proyectos locales de prueba (sin sincronizar)', connectionFailed: 'No se pudo cargar la lista del servidor. Comprueba la conexión e inténtalo de nuevo.', openCloudProject: 'Abrir proyecto en la nube' },
  de: { unlocked: 'Verschlüsselungsschlüssel entsperrt.', badPassword: 'Der Schlüssel konnte nicht entsperrt werden. Prüfe das Verschlüsselungspasswort.', writerBusy: 'Ein anderer Tab verwendet den sicheren Speicher. Schließe ihn und versuche es erneut.', storageUnavailable: 'Sicherer Browserspeicher ist nicht verfügbar.', legalRequired: 'Die aktuellen Bedingungen müssen akzeptiert werden', stale: 'Die Bedingungen wurden geändert. Lies den neuen Text und bestätige ihn erneut.', onlineOnly: 'Web benötigt eine Serververbindung. Der Server speichert Nutzerdaten; E2EE läuft im Browser.', cloudProjects: 'worta-Cloudprojekte', refreshProjects: 'Liste aktualisieren', projectCount: 'Serverprojekte: {count} von {limit}', noCloudProjects: 'Es gibt noch keine Cloudprojekte auf dem Server.', projectIdsOnly: 'Der Server liefert nur Kennungen. Entsperre den Schlüssel, um unterstützte Notizen zu lesen.', localWorkspace: 'Lokale Testprojekte öffnen (nicht synchronisiert)', connectionFailed: 'Die Serverliste konnte nicht geladen werden. Verbindung prüfen und erneut versuchen.', openCloudProject: 'Cloudprojekt öffnen' },
  fr: { unlocked: 'Clé de chiffrement déverrouillée.', badPassword: 'Impossible de déverrouiller la clé. Vérifiez le mot de passe de chiffrement.', writerBusy: 'Un autre onglet utilise le stockage sécurisé. Fermez-le et réessayez.', storageUnavailable: 'Le stockage sécurisé du navigateur est indisponible.', legalRequired: 'Les conditions en vigueur doivent être acceptées', stale: 'Les conditions ont changé. Consultez le nouveau texte et confirmez-le à nouveau.', onlineOnly: 'Le Web nécessite une connexion au serveur. Le serveur conserve les données ; E2EE est exécuté dans ce navigateur.', cloudProjects: 'Projets cloud worta', refreshProjects: 'Actualiser la liste', projectCount: 'Projets serveur : {count} sur {limit}', noCloudProjects: 'Aucun projet cloud sur le serveur pour le moment.', projectIdsOnly: 'Le serveur ne renvoie que des identifiants. Déverrouillez pour lire les notes prises en charge.', localWorkspace: 'Ouvrir les projets de test locaux (non synchronisés)', connectionFailed: 'Impossible de charger la liste du serveur. Vérifiez la connexion et réessayez.', openCloudProject: 'Ouvrir le projet cloud' },
  pt_BR: { unlocked: 'Chave de criptografia desbloqueada.', badPassword: 'Não foi possível desbloquear a chave. Verifique a senha de criptografia.', writerBusy: 'Outra aba está usando o armazenamento seguro. Feche-a e tente novamente.', storageUnavailable: 'O armazenamento seguro do navegador não está disponível.', legalRequired: 'É necessário aceitar os termos atuais', stale: 'Os termos mudaram. Leia o novo texto e confirme novamente.', onlineOnly: 'A Web exige conexão com o servidor. O servidor mantém os dados; E2EE é executado neste navegador.', cloudProjects: 'Projetos na nuvem worta', refreshProjects: 'Atualizar lista', projectCount: 'Projetos no servidor: {count} de {limit}', noCloudProjects: 'Ainda não há projetos na nuvem no servidor.', projectIdsOnly: 'O servidor retorna apenas identificadores. Desbloqueie para ler as notas compatíveis.', localWorkspace: 'Abrir projetos locais de teste (não sincronizados)', connectionFailed: 'Não foi possível carregar a lista do servidor. Verifique a conexão e tente novamente.', openCloudProject: 'Abrir projeto na nuvem' },
}

const creationCopy = {
  ru: { title: 'Создать облачный проект', name: 'Название проекта', saving: 'Сохраняем проект…', saved: 'Облачный проект создан.', failed: 'Не удалось подтвердить создание. Проверьте подключение и повторите с тем же названием.', invalid: 'Название должно занимать не более 512 байт.', limit: 'Достигнут лимит облачных проектов.', unavailable: 'Создание проектов пока недоступно для этого аккаунта.' },
  en: { title: 'Create cloud project', name: 'Project name', saving: 'Saving project…', saved: 'Cloud project created.', failed: 'Could not confirm creation. Check your connection and retry with the same name.', invalid: 'Enter a name of at most 512 bytes.', limit: 'The cloud project limit has been reached.', unavailable: 'Project creation is not yet available for this account.' },
  es: { title: 'Crear proyecto en la nube', name: 'Nombre del proyecto', saving: 'Guardando proyecto…', saved: 'Proyecto en la nube creado.', failed: 'No se pudo confirmar la creación. Comprueba tu conexión y vuelve a intentarlo con el mismo nombre.', invalid: 'Introduce un nombre de hasta 512 bytes.', limit: 'Se ha alcanzado el límite de proyectos en la nube.', unavailable: 'Esta cuenta aún no puede crear proyectos.' },
  de: { title: 'Cloudprojekt erstellen', name: 'Projektname', saving: 'Projekt wird gespeichert…', saved: 'Cloudprojekt erstellt.', failed: 'Die Erstellung konnte nicht bestätigt werden. Prüfe die Verbindung und versuche es erneut mit demselben Namen.', invalid: 'Gib einen Namen mit höchstens 512 Byte ein.', limit: 'Das Limit für Cloudprojekte ist erreicht.', unavailable: 'Für dieses Konto ist das Erstellen von Projekten noch nicht verfügbar.' },
  fr: { title: 'Créer un projet cloud', name: 'Nom du projet', saving: 'Enregistrement du projet…', saved: 'Projet cloud créé.', failed: 'Impossible de confirmer la création. Vérifiez votre connexion et réessayez avec le même nom.', invalid: 'Saisissez un nom de 512 octets maximum.', limit: 'La limite de projets cloud est atteinte.', unavailable: 'La création de projets n’est pas encore disponible pour ce compte.' },
  pt_BR: { title: 'Criar projeto na nuvem', name: 'Nome do projeto', saving: 'Salvando projeto…', saved: 'Projeto na nuvem criado.', failed: 'Não foi possível confirmar a criação. Verifique a conexão e tente novamente com o mesmo nome.', invalid: 'Digite um nome de até 512 bytes.', limit: 'O limite de projetos na nuvem foi atingido.', unavailable: 'A criação de projetos ainda não está disponível para esta conta.' },
} satisfies Record<SupportedLanguage, Record<'title' | 'name' | 'saving' | 'saved' | 'failed' | 'invalid' | 'limit' | 'unavailable', string>>

const setupCopy = {
  ru: { action: 'Настроить облачную синхронизацию', hint: 'Это действие доступно для пустого аккаунта без других устройств.', busy: 'Проверяем облачную синхронизацию…', failed: 'Не удалось настроить синхронизацию. Повторите попытку.', used: 'Первоначальная настройка недоступна: в аккаунте уже есть проекты, история или другое устройство.' },
  en: { action: 'Set up cloud sync', hint: 'Available for an empty account with no other devices.', busy: 'Checking cloud sync…', failed: 'Could not set up sync. Try again.', used: 'Initial setup is unavailable because the account already has projects, history, or another device.' },
  es: { action: 'Configurar sincronización en la nube', hint: 'Disponible para una cuenta vacía sin otros dispositivos.', busy: 'Comprobando la sincronización…', failed: 'No se pudo configurar la sincronización. Inténtalo de nuevo.', used: 'La cuenta ya tiene proyectos, historial u otro dispositivo.' },
  de: { action: 'Cloud-Synchronisierung einrichten', hint: 'Für ein leeres Konto ohne weitere Geräte verfügbar.', busy: 'Cloud-Synchronisierung wird geprüft…', failed: 'Synchronisierung konnte nicht eingerichtet werden. Versuche es erneut.', used: 'Das Konto hat bereits Projekte, einen Verlauf oder ein weiteres Gerät.' },
  fr: { action: 'Configurer la synchronisation cloud', hint: 'Disponible pour un compte vide sans autre appareil.', busy: 'Vérification de la synchronisation…', failed: 'Impossible de configurer la synchronisation. Réessayez.', used: 'Le compte contient déjà des projets, un historique ou un autre appareil.' },
  pt_BR: { action: 'Configurar sincronização na nuvem', hint: 'Disponível para uma conta vazia sem outros dispositivos.', busy: 'Verificando sincronização…', failed: 'Não foi possível configurar a sincronização. Tente novamente.', used: 'A conta já contém projetos, histórico ou outro dispositivo.' },
} satisfies Record<SupportedLanguage, Record<'action' | 'hint' | 'busy' | 'failed' | 'used', string>>

const locale = useLocaleStore()
const t = locale.translate
const words = computed(() => copy[locale.language])
const createWords = computed(() => creationCopy[locale.language])
const setupWords = computed(() => setupCopy[locale.language])
const props = defineProps<{ checkpoint?: () => Promise<boolean>; session?: BrowserCloudAccountSession; workspacePage?: boolean; section?: 'project' | 'texts' | 'notes' | 'maps' | 'game' }>()
const emit = defineEmits<{ statusChange: [status: BrowserCloudAccountSession['status']]; navigate: [section: NonNullable<typeof props.section>] }>()
const progressStages = new Map<string, string>()
const documentViews = new Map<string, DocumentViewState>()
provide(documentViewsKey, documentViews)
const session = props.session ?? new BrowserCloudAccountSession()
const status = ref(session.status)
const username = ref('')
const remember = ref(false)
const trust = ref(false)
onMounted(() => {
  if (!props.session) return
  const cause = takeRestoreError(props.session)
  if (cause instanceof KeyNotProvisionedError) needsProvisioning.value = true
  else if (cause) error.value = safeError(cause, 'login')
  refresh()
})
const accountPasswordInput = ref<HTMLInputElement | null>(null)
const encryptionPasswordInput = ref<HTMLInputElement | null>(null)
const connectedUsername = ref<string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const needsProvisioning = ref(false)
const provisioningBusy = ref(false)
const provisioningError = ref<string | null>(null)
const recoveryKey = ref<string | null>(null)
const provisioningPasswordInput = ref<HTMLInputElement | null>(null)
const provisioningConfirmInput = ref<HTMLInputElement | null>(null)
const workspaceOpen = ref(false)
const workspace = ref<{ canLeave: () => boolean } | null>(null)
const legalOpen = ref(false)
const legalStale = ref(false)
const cloudProjects = ref<CloudProjectsResponse | null>(null)
const covers = ref<Record<string, { blob: string; url: string }>>({})
const cloudProjectMetadata = ref<Record<string, CloudProjectMetadata | null>>({})
// Reuse only the current unlocked catalog and covers matching its authenticated references.
provide(manuscriptNamesKey, computed(() => {
  const ids = status.value === 'unlocked' ? cloudProjects.value?.cloud_project_ids ?? [] : []
  return manuscriptNames(ids.flatMap(id => {
    const read = cloudProjectMetadata.value[id]
    return read ? [{
      id: read.projectId, name: read.metadata.name, cover_image: coverFor(id),
      stages: (read.structure?.stages ?? []).flatMap(row => row.stage
        ? [{ id: row.header.entity_id, name: row.stage.name }] : []),
    }] : []
  }))
}))
const cloudProjectMetadataLoading = ref<Record<string, boolean>>({})
const cloudProjectMetadataError = ref<Record<string, string>>({})
const blocked = computed(() => new Set([...(session.blockedGroups ?? []),
  ...Object.values(cloudProjectMetadata.value).flatMap(row => row?.blockedGroups ?? [])]))
const formatWarning = computed(() => {
  if (Object.values(cloudProjectMetadataError.value).some(code => ['sync_format_unsupported', 'sync_group_unsupported'].includes(code)))
    return compatibilityWarning(locale.translate, [])
  return blocked.value.size ? compatibilityWarning(locale.translate, [...blocked.value]) : null
})
const partialHistory = computed(() => !!formatWarning.value)
const selectedCloudProject = ref<string | null>(null)
const projectOpen = computed(() => !!selectedCloudProject.value)
const projectTiles = new Map<string, HTMLButtonElement>()

function registerProjectTile(id: string, element: unknown): void {
  if (element instanceof HTMLButtonElement) projectTiles.set(id, element)
  else projectTiles.delete(id)
}

const unpublished = {
  ru: 'Данные проекта ещё не опубликованы. Синхронизируйте проект в настольном приложении.',
  en: 'Project data has not been published yet. Sync the project in the desktop app.',
  es: 'Los datos del proyecto aún no se han publicado. Sincroniza el proyecto en la aplicación de escritorio.',
  de: 'Projektdaten wurden noch nicht veröffentlicht. Synchronisiere das Projekt in der Desktop-App.',
  fr: 'Les données du projet ne sont pas encore publiées. Synchronisez le projet dans l’application de bureau.',
  pt_BR: 'Os dados do projeto ainda não foram publicados. Sincronize o projeto no aplicativo de desktop.',
}
// The account game is verified as part of the complete recovery stream.
const gameSource = computed(() => {
  const ids = cloudProjects.value?.cloud_project_ids ?? []
  // A write in a later project can advance the shared account before the
  // next catalog refresh. Prefer its authenticated revision over list order.
  let source: string | undefined
  let revision = -1
  for (const id of ids) {
    const read = cloudProjectMetadata.value[id]
    if (read && (read.game?.head.revision ?? 0) > revision) {
      source = id
      revision = read.game?.head.revision ?? 0
    }
  }
  return source
})
const preferences = inject(webSettingsKey,null)
const planningDay = computed(() => preferences?.planningDay.value ?? todayIsoDate())
const threshold = computed(() => activityThreshold(preferences?.snapshot.value?.values, planningDay.value))
const gameEnabled = computed(() => preferences?.snapshot.value?.values.game_mode !== false)
const streakEnabled = computed(() => preferences?.snapshot.value?.values.global_streak !== false)
const globalStreak = computed(() => {
  if (blocked.value.has('activity')) return null
  const game = (gameSource.value ? cloudProjectMetadata.value[gameSource.value] : emptyCatalog.value)?.game
  return game ? globalStreakView(game, planningDay.value, streakEnabled.value,
    gameEnabled.value && !!preferences?.snapshot.value) : null
})
// A missing encrypted stream must not turn a partial sum into an account total.
const writingActivity = computed(() => {
  const ids = cloudProjects.value?.cloud_project_ids
  if (blocked.value.has('activity') || !ids || cloudCatalogBusy.value || cloudCatalogError.value ||
      preferences?.snapshot.value?.values.show_written_today_in_all_projects === false) return
  return webWritingActivity(ids, cloudProjectMetadata.value, planningDay.value)
})
const initialDocument = ref<string>()
const initialStage = ref<string>()
const projectOrigin = ref(false)
const readerGeneration = ref(0)
const search = ref('')
const phone = useLayoutQuery(phoneLayout)
const touchTablet = useLayoutQuery('(min-width: 600px) and (any-pointer: coarse)')
const notificationHost = ref<HTMLElement | null>(null)
const phoneCatalog = computed(() => phone.value && props.workspacePage && props.section === 'project')
const layoutKey = 'worta.web.phone.projectView'
const compact = ref(true)
onMounted(() => {
  if (!props.workspacePage) return
  try { compact.value = localStorage.getItem(layoutKey) !== 'large' }
  catch { /* Storage may be disabled in private browsing. */ }
})
function toggleLayout() {
  compact.value = !compact.value
  try { localStorage.setItem(layoutKey, compact.value ? 'compact' : 'large') }
  catch { /* Keep the choice for this session. */ }
}
const compactCards = computed(() => phone.value ? phoneCatalog.value && compact.value : touchTablet.value)
const statusFilter = ref<ProjectStatus | 'all'>('all')
const sort = ref<ProjectSort>('manual')
watch([() => !!preferences?.snapshot.value, () => props.section], ([,section]) => {
  const data = preferences?.snapshot.value
  if (section !== 'project' || !data) return
  statusFilter.value = data.values.frontend_project_filter ?? 'all'
  sort.value = data.values.frontend_project_sort ?? 'manual'
}, {immediate:true})
async function changeFilter(status:ProjectStatus | 'all', order:ProjectSort) {
  statusFilter.value = status
  sort.value = order
  try {
    await preferences?.update({frontend_project_sort:order,frontend_project_filter:status})
  } catch {
    // The local view remains usable. The adapter exposes the failure to the toolbar.
  }
}
function coverFor(id: string) {
  const cover = covers.value[id]
  return cover && cover.blob === cloudProjectMetadata.value[id]?.metadata.cover_reference?.blob_id ? cover.url : null
}
function cardData(read: CloudProjectMetadata | null | undefined) {
  if (!read) return null
  const metadata = read.metadata
  const unit = metadata.unit as UnitCode
  const stages = read.structure?.stages ?? []
  const owners = stages.length ? stages.map(stage => stage.header.entity_id) : [null]
  const activityBlocked = blocked.value.has('activity')
  let total: number | null = 0
  for (const owner of owners) {
    if (activityBlocked) { total = null; break }
    const chain = read.progress?.find(row => row.stage_id === owner)
    if (!chain) {
      if (read.progress && read.planHead && !read.nativeBootstrap) continue
      total = null
      break
    }
    const last = chain.entries.at(-1)
    total += progressDisplay(progressMicros(last?.new_total ?? chain.base_total), unit, last?.unit ?? unit)
  }
  const owner = read.games?.find(value => value.event.header.stage_id === null)
  const streak = owner?.displayStreak ?? owner?.state.streak
  const status = metadata.status === 'активен' ? 'Активен' : metadata.status === 'завершен' ? 'Завершён' : 'В архиве'
  return {
    streak: !activityBlocked && streakEnabled.value && showProjectStreak(metadata, stages.length, threshold.value) && (read.game?.state.global_streak.enabled ?? true)
      ? projectStreakView(streak, planningDay.value, !!read.planHead && !read.nativeBootstrap && !!read.games
        && !!read.progress && read.progress.every(chain => !chain.entries.length)) : null,
    project: { ...metadata, total, unit, cover_image: coverFor(read.projectId) }, status,
    progress: total === null ? 0 : progressPercentage({ goal: metadata.goal, infinite: metadata.infinite, total }),
    stageCount: read.structure?.stages.length ?? 0,
    overdue: metadata.status === 'активен' && !!metadata.deadline && metadata.deadline < planningDay.value,
  }
}
const emptyCatalog = ref<import('@/platform/web/cloudRead').EmptyCatalogRead | null>(null)
const catalogSource = computed(() => cloudProjects.value?.cloud_project_count === 0 ? emptyCatalog.value : Object.values(cloudProjectMetadata.value)
  .filter((row): row is CloudProjectMetadata => !!row?.catalog && !!row.linearAccount)
  .sort((a,b) => b.cursor - a.cursor)[0])
const catalog = computed(() => catalogSource.value?.catalog ? catalogView(catalogSource.value.catalog) : null)
const folders = computed(() => catalog.value?.folders ?? [])
const newFolderId = () => crypto.randomUUID()
type CatalogSource = NonNullable<typeof catalogSource.value>
const folderDraft = ref<{id:string; name:string; source:CatalogSource} | null>(null)
function editFolder(id: string, name: string) {
  if (partialHistory.value) return
  if (catalogSource.value) folderDraft.value = {id, name, source:catalogSource.value}
}
const loadingEmptyCatalog = ref(false)
const catalogSaving = ref(false)
const catalogFailure = ref<false | 'changed' | 'failed'>(false)
const collapsed = ref(new Set<string>())
function isFolderCollapsed(id: string | null) { return !!id && collapsed.value.has(id) }
function toggleFolder(id: string) {
  if (collapsed.value.has(id)) collapsed.value.delete(id)
  else collapsed.value.add(id)
}
async function writeCatalog(edit: CatalogEdit) {
  if (partialHistory.value) return
  const source = folderDraft.value?.source ?? catalogSource.value
  const signal = cloudCatalogController?.signal
  if (!source || !signal || signal.aborted || catalogSaving.value) return
  catalogSaving.value = true
  catalogFailure.value = false
  try {
    const verified = await session.changeCatalog(source, edit, signal)
    if (signal.aborted || session.status !== 'unlocked') return
    if (verified.projectId === null) emptyCatalog.value = verified
    else cloudProjectMetadata.value[verified.projectId] = verified
    folderDraft.value = null
  } catch (error) {
    if (signal.aborted || session.status !== 'unlocked') return
    // A conflicting drag or deletion was not applied. Render the verified
    // remote state before the next gesture, without replaying it automatically.
    if (error instanceof FolderRevisionConflict && !folderDraft.value) {
      const latest = error.snapshot
      if (latest.projectId === null) emptyCatalog.value = latest
      else cloudProjectMetadata.value[latest.projectId] = latest
      catalogFailure.value = 'changed'
      return
    }
    catalogFailure.value = 'failed'
  } finally { catalogSaving.value = false }
}
function deleteFolder(folder: {id:string; name:string}) {
  if (partialHistory.value) return
  if (window.confirm(t('Удалить папку «{name}»? Проекты останутся без папки.', {name:folder.name})))
    void writeCatalog({kind:'folder', id:folder.id, name:null})
}
function dropProject(id: string, folder: string | null, other?: string) {
  if (!catalog.value || catalogSaving.value || !catalog.value.order.includes(id)) return
  const move = folder !== (catalog.value.membership.get(id) ?? null) ? {id, folder} : undefined
  if (sort.value !== 'manual' || !other || other === id) {
    if (move) void writeCatalog({kind:'folder_membership', ...move})
    return
  }
  const visible = projectGroups.value.flatMap(group => group.projects.map(item => item.id))
  const from = visible.indexOf(id), to = visible.indexOf(other)
  if (from < 0 || to < 0) return
  visible.splice(from,1)
  visible.splice(to,0,id)
  // Reorder only visible slots, preserving filtered-out projects.
  const selected = new Set(visible)
  let index = 0
  const ids = catalog.value.order.map(item => selected.has(item) ? visible[index++]! : item)
  void writeCatalog({kind:'project_order', ids, move})
}
const { start: startMove, clearProjectPointerDrag } = useProjectPointerDrag(dropProject)
const canDrag = computed(() => !partialHistory.value && !!catalog.value && !catalogSaving.value && (sort.value === 'manual' || !!folders.value.length))
let draggedId: string | undefined
function dragCard(event: DragEvent, id: string) {
  if (!canDrag.value || !event.dataTransfer) return event.preventDefault()
  draggedId = id
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('application/x-nfprogress-project-id', id)
  event.dataTransfer.setData('text/plain', id)
}
function dropCard(event: DragEvent, folder: string | null) {
  const id = draggedId
  draggedId = undefined
  if (id && canDrag.value) dropProject(id, folder, (event.target as HTMLElement).closest<HTMLElement>('[data-project-id]')?.dataset.projectId)
}
const visibleProjects = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  const items = (cloudProjects.value?.cloud_project_ids ?? []).map((id, index) => {
    const read = cloudProjectMetadata.value[id]
    const card = cardData(read)
    return {
      id, card, metadata: read?.metadata,
      name: read?.metadata.name ?? `${t('Проект')} ${locale.formatNumber(index + 1, 0)}`,
      updated_at: read?.updatedAt ?? null, deadline: read?.metadata.deadline ?? null,
      progress: card?.progress ?? 0,
    }
  }).filter(item => (item.name.toLocaleLowerCase().includes(query)
      || ((!props.section || props.section === 'project') && cloudProjectMetadata.value[item.id]?.structure?.stages.some(row => row.stage?.name.toLocaleLowerCase().includes(query))))
    && (statusFilter.value === 'all' || item.metadata?.status === statusFilter.value))
  // SQLite reads project_order before applying a stable sort to the filtered list.
  if (catalog.value) {
    const ranks = new Map(catalog.value.order.map((id,i) => [id, i]))
    items.sort((a,b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity))
  }
  return items.sort((a,b) => compareProjects(sort.value, a, b))
})
watch([selectedCloudProject, status, () => props.section], () => {
  cloudCreateSaved.value = false
  if (status.value !== 'unlocked' || props.section !== 'project') {
    search.value = ''
    statusFilter.value = 'all'
    sort.value = 'manual'
  }
})

const reader = ref<{ refreshDisabled: boolean; refreshSection(): Promise<void>; canLeave(): boolean; beforeNavigation(): Promise<boolean>; fromHub: boolean; selectedStage: string | null; selectedDocument: string | null; searchRecovery(): SearchRecovery | null; focusBack(): void } | null>(null)
// Desktop opens manuscripts under /projects, even when selected in the texts list.
const projectResource = computed(() => props.section === 'texts' && !!selectedCloudProject.value
  || !!resourceKind.value && reader.value?.fromHub === false)
function canLeave() { return reader.value?.beforeNavigation() ?? true }
const resourceKind = computed(() => props.workspacePage && (props.section === 'maps' || props.section === 'notes') ? props.section : null)
const withheldList = computed(() => props.workspacePage && cloudCatalogOpen.value && !selectedCloudProject.value && (
  props.section === 'texts' && blocked.value.has('document') || props.section === 'maps' && blocked.value.has('map')
  || props.section === 'notes' && blocked.value.has('note')))
const textItems = computed(() => (cloudProjects.value?.cloud_project_ids ?? []).flatMap(id => {
  const read = cloudProjectMetadata.value[id]
  if (!read?.documentIndex) return []
  return read.documentIndex.flatMap(doc => {
    const owner = doc.stage_id
      ? read.structure?.stages.find(row => row.header.entity_id === doc.stage_id)?.stage
      : read.metadata
    if (owner?.work_method !== 'app') return []
    return [{ id: doc.id, project_id: id, stage_id: doc.stage_id,
      name: doc.stage_id ? `${read.metadata.name}: ${owner.name}` : read.metadata.name,
      updated_at: doc.updated_at }]
  })
}))
const resourceSearch = ref({ notes: '', maps: '' })
const resourceProjects = computed(() => visibleProjects.value.map(({ id, name, card }) => {
  const read = cloudProjectMetadata.value[id]
  return { id, name, stages_enabled: !!card?.stageCount || !!read?.metadata.stages_enabled, stages: read?.structure?.stages ?? [],
    cover_image: coverFor(id),
    notes_updated_at: read?.resourceDates?.notes_updated_at ?? null,
    mindmap_updated_at: read?.resourceDates?.mindmap_updated_at ?? null }
}))
watch([resourceKind, cloudProjects, status], ([kind, projects, state]) => {
  if (!kind || state !== 'unlocked' || !projects || !location.hash) return
  const id = projects.cloud_project_ids.find(value => '#' + encodeURIComponent(value) === location.hash)
  if (id) {
    history.replaceState(history.state, '', location.pathname + location.search)
    void openProject(id)
  }
})
const projectGroups = computed(() => [{id:null, name:t('Без папки')}, ...folders.value].map(group => ({
  ...group, projects:visibleProjects.value.filter(item => (catalog.value?.membership.get(item.id) ?? null) === group.id),
})).filter(group => group.id || group.projects.length))
const projectContext = ref<{ id: string; x: number; y: number } | null>(null)
const initialEditCursor = ref<number>()
const projectActions = computed<ContextAction[]>(() => {
  if (partialHistory.value) return []
  const read = projectContext.value && cloudProjectMetadata.value[projectContext.value.id]
  if (!read || (!read.planHead && !read.nativeMetadataHead && !catalog.value)) return []
  const actions: ContextAction[] = []
  if ((read.nativeMetadataHead || (read.planHead && !read.nativeBootstrap)) && read.metadata.status !== 'завершен' && read.metadata.name !== 'Общий проект') {
    actions.push({id:'edit', label:t('Изменить')},
      {id:'archive', label:t(read.metadata.status === 'в архиве' ? 'Вернуть в активные' : 'В архив')})
    if (syncEnabled(read.projectId) === false) return actions.slice(0,1)
    const total = cardData(read)?.project.total
    if (total != null && !read.metadata.infinite && read.metadata.goal != null && total >= read.metadata.goal)
      actions.push({id:'complete', label:t('Завершить')})
  }
  const current = catalog.value?.membership.get(read.projectId)
  const available = folders.value.filter(folder => folder.id !== current)
  if (available.length === 1) actions.push({id:'folder:' + available[0]!.id,
    label:t('В папку «{name}»', {name:available[0]!.name}), separator:!!actions.length})
  if (available.length > 1) actions.push({id:'folder-menu', label:t('В папку'), separator:!!actions.length,
    children:available.map(f => ({id:'folder:' + f.id,label:f.name}))})
  if (current) actions.push({id:'folder:',label:t('Убрать из папки')})
  if (read.metadata.name !== 'Общий проект')
    actions.push({id:'delete', label:t('Удалить'), danger:true, separator:true, disabledReason:t('Недоступно')})
  return actions
})
async function selectProjectAction(action: ContextAction) {
  const id = projectContext.value?.id
  if (!id || !projectActions.value.some(item => item.id === action.id || item.children?.some(child => child.id === action.id))) return
  const read = cloudProjectMetadata.value[id]
  projectContext.value = null
  if (action.id.startsWith('folder:')) {
    void writeCatalog({kind:'folder_membership', id, folder:action.id.slice(7) || null})
    return
  }
  if (!read || catalogSaving.value) return
  if (action.id === 'edit') return openProject(id, undefined, read.cursor)
  if (action.id !== 'archive' && action.id !== 'complete') return
  const signal = cloudCatalogController?.signal
  if (!signal || signal.aborted) return
  const nextStatus = action.id === 'complete' ? 'завершен' : read.metadata.status === 'в архиве' ? 'активен' : 'в архиве'
  if (nextStatus === 'завершен' && !window.confirm(t(
    'Завершить проект «{name}»? После этого он будет доступен только для просмотра.', { name: read.metadata.name },
  ))) return
  catalogSaving.value = true
  catalogFailure.value = false
  try {
    const verified = await session.changeProjectStatus(read, nextStatus, signal)
    if (!signal.aborted && session.status === 'unlocked') cloudProjectMetadata.value[id] = verified
  } catch {
    if (!signal.aborted) catalogFailure.value = 'failed'
  } finally { catalogSaving.value = false }
}
watch([status, () => props.section, selectedCloudProject], () => { projectContext.value = null })
function locationInSection() {
  const id = selectedCloudProject.value
  if (!id) return null
  return { id, stage: reader.value?.selectedStage ?? undefined,
    document: props.section === 'texts' ? reader.value?.selectedDocument ?? initialDocument.value : undefined }
}

// Called only after the router has accepted the unsaved-changes guard.
async function restoreSection(location: ReturnType<typeof locationInSection>, fromProject: boolean) {
  if (status.value !== 'unlocked') return
  const target = location && cloudProjects.value?.cloud_project_ids.includes(location.id) ? location : null
  if (!target) return closeProject()
  initialEditCursor.value = undefined
  initialDocument.value = target.document
  initialStage.value = target.stage
  projectOrigin.value = fromProject
  readerGeneration.value++
  selectedCloudProject.value = target.id
  await nextTick()
  reader.value?.focusBack?.()
}

async function openProject(id: string, documentId?: string, editCursor?: number): Promise<void> {
  if (props.workspacePage && props.checkpoint && !await props.checkpoint()) return
  projectOrigin.value = false
  initialStage.value = undefined
  initialEditCursor.value = editCursor
  initialDocument.value = documentId
  selectedCloudProject.value = id
  await nextTick()
  initialEditCursor.value = undefined
  reader.value?.focusBack?.()
}

async function showProjects(): Promise<void> {
  if (!selectedCloudProject.value) return
  if (await (props.checkpoint?.() ?? canLeave())) await closeProject()
}
async function closeProject() {
  const id = selectedCloudProject.value
  if (!id) return
  initialDocument.value = undefined
  selectedCloudProject.value = null
  initialStage.value = undefined
  projectOrigin.value = false
  await nextTick()
  if (cloudCatalogController && cloudProjectMetadata.value[id]?.nativeMetadataHead && !cloudProjectMetadata.value[id]?.planHead)
    void loadCloudProjectMetadata([id], cloudCatalogController, cloudCatalogGeneration)
  projectTiles.get(id)?.focus()
}
async function newProject() {
  if (partialHistory.value) return
  await showProjects()
  if (selectedCloudProject.value || status.value !== 'unlocked' || syncMode.value !== 3 || busy.value) return
  cloudCreateSaved.value = false
  cloudCreateError.value = null
  planOpen.value = true
}
const selectionLoading = ref(false)
const selectionFailed = ref(false)
const cloudCatalogOpen = ref(false)
const cloudCatalogBusy = ref(false)
const cloudCatalogError = ref<string | null>(null)
const cloudProjectName = ref('')
const cloudCreateBusy = ref(false)
const cloudCreateSaved = ref(false)
const cloudCreateError = ref<string | null>(null)
let cloudCreateController: AbortController | null = null
const syncMode = ref<1 | 2 | 3 | null>(null)
const syncBusy = ref(false)
const syncError = ref<string | null>(null)
let syncController: AbortController | null = null
let cloudCatalogGeneration = 0
let cloudCatalogController: AbortController | null = null

function refresh(): void {
  status.value = session.status
  connectedUsername.value = session.username
}

function clearCloudCatalog(): void {
  recoveryKey.value = null
  progressStages.clear()
  void nextTick(() => documentViews.clear())
  clearProjectPointerDrag()
  draggedId = undefined
  folderDraft.value = null
  emptyCatalog.value = null
  collapsed.value.clear()
  catalogFailure.value = false
  initialDocument.value = undefined
  selectedCloudProject.value = null
  initialStage.value = undefined
  projectOrigin.value = false
  cloudCatalogGeneration += 1
  cloudCatalogController?.abort()
  cloudCatalogController = null
  selectionLoading.value = selectionFailed.value = false
  cloudProjects.value = null
  resourceSearch.value = { notes: '', maps: '' }
  covers.value = {}
  cloudProjectMetadata.value = {}
  cloudProjectMetadataLoading.value = {}
  cloudProjectMetadataError.value = {}
  cloudCatalogError.value = null
  cloudCatalogBusy.value = false
  cloudCatalogOpen.value = false
}

async function loadCloudProjectMetadata(ids: string[], controller: AbortController, generation: number, refresh = false): Promise<void> {
  if (typeof session.readCloudProject !== 'function') return
  const loading = { ...cloudProjectMetadataLoading.value }
  for (const id of ids) loading[id] = true
  cloudProjectMetadataLoading.value = loading
  // A manual refresh must read live history, but the history covers the whole account.
  const delivery = refresh ? 'recovery' : 'cached-recovery'
  const batch = props.workspacePage && ids.length > 1 && session.readCatalogProjects
    ? session.readCatalogProjects(ids, controller.signal, delivery) : undefined
  await Promise.all(ids.map(async id => {
    try {
      const value = batch ? (await batch).get(id)
        : await session.readCloudProject(id, controller.signal, props.workspacePage ? delivery : undefined)
      if (!value) throw new BrowserCloudReadError('project_not_authorized')
      if (value instanceof BrowserCloudReadError) throw value
      if (generation !== cloudCatalogGeneration || controller.signal.aborted) return
      cloudProjectMetadata.value = { ...cloudProjectMetadata.value, [id]: value }
      const nextError = { ...cloudProjectMetadataError.value }
      delete nextError[id]
      cloudProjectMetadataError.value = nextError
      const reference = value.metadata.cover_reference
      if (props.workspacePage && reference) {
        // A missing or unverifiable image must not prevent opening the project.
        const url = await session.readProjectCover(id, reference, controller.signal).catch(() => null)
        if (url && generation === cloudCatalogGeneration && !controller.signal.aborted)
          covers.value[id] = { blob: reference.blob_id, url }
      }
    } catch (cause) {
      if (generation !== cloudCatalogGeneration || controller.signal.aborted) return
      cloudProjectMetadata.value = { ...cloudProjectMetadata.value, [id]: null }
      cloudProjectMetadataError.value = { ...cloudProjectMetadataError.value, [id]: cause instanceof BrowserCloudReadError || cause instanceof BrowserPersistenceError ? cause.code : 'connection_failed' }
    } finally {
      if (generation === cloudCatalogGeneration && !controller.signal.aborted) {
        cloudProjectMetadataLoading.value = { ...cloudProjectMetadataLoading.value, [id]: false }
      }
    }
  }))
}

let manualCatalogRequest: AbortController | undefined
async function loadCloudCatalog(): Promise<void> {
  await requestCatalog(false)
}

async function requestCatalog(live: boolean): Promise<void> {
  selectionLoading.value = selectionFailed.value = false
  initialDocument.value = undefined
  selectedCloudProject.value = null
  initialStage.value = undefined
  projectOrigin.value = false
  cloudCatalogController?.abort()
  const controller = new AbortController(), generation = ++cloudCatalogGeneration
  cloudCatalogController = controller
  manualCatalogRequest = live ? controller : undefined
  cloudCatalogBusy.value = true
  cloudCatalogError.value = null
  try {
    const result = await session.listCloudProjects(controller.signal)
    if (generation !== cloudCatalogGeneration || !['authenticated', 'unlocked'].includes(session.status)) return
    cloudProjects.value = { ...result }
  } catch (cause) {
    if (generation !== cloudCatalogGeneration || controller.signal.aborted) return
    if (cause instanceof StaleAuthContextError) {
      refresh()
      clearCloudCatalog()
      return
    }
    if (cause instanceof ApiError && cause.status === 401) {
      refresh()
      clearCloudCatalog()
      return
    }
    cloudCatalogError.value = words.value.connectionFailed
  } finally {
    if (generation === cloudCatalogGeneration) cloudCatalogBusy.value = false
  }
}

function resetSyncSetup(): void {
  syncController?.abort()
  syncController = null
  syncMode.value = null
  syncBusy.value = false
  syncError.value = null
}

async function checkSyncMode(activate = false): Promise<void> {
  if (!props.session || session.status !== 'unlocked' || syncBusy.value) return
  const controller = new AbortController()
  syncController = controller
  syncBusy.value = true
  syncError.value = null
  try {
    if (activate) await session.setupInitialCloudSync(controller.signal)
    const mode = await session.cloudSyncMode(controller.signal)
    if (!controller.signal.aborted) {
      syncMode.value = mode
      if (!activate && mode === 3 && cloudProjects.value?.cloud_project_count && cloudCatalogController
        && manualCatalogRequest !== cloudCatalogController
        && Object.keys(cloudProjectMetadataError.value).length) {
        await loadCloudProjectMetadata(cloudProjects.value.cloud_project_ids, cloudCatalogController, cloudCatalogGeneration)
      }
    }
  } catch (cause) {
    if (!controller.signal.aborted) {
      syncError.value = cause instanceof ApiError && cause.code === 'initial_web_sync_requires_empty_account'
        ? setupWords.value.used : setupWords.value.failed
    }
  } finally {
    if (syncController === controller) {
      syncController = null
      syncBusy.value = false
    }
  }
}

function resetCloudCreate(): void {
  planOpen.value = false
  cloudCreateController?.abort()
  cloudCreateController = null
  cloudProjectName.value = ''
  cloudCreateBusy.value = false
  cloudCreateSaved.value = false
  cloudCreateError.value = null
}

async function createCloudProject(project?: ProjectCreate): Promise<void> {
  if (partialHistory.value) return
  const name = (project?.name ?? cloudProjectName.value).trim()
  if (session.status !== 'unlocked' || (props.session && syncMode.value !== 3) || busy.value || cloudCreateBusy.value || !name) return
  cloudCreateError.value = null
  cloudCreateSaved.value = false
  if (!props.workspacePage && Object.values(cloudProjectMetadata.value).some(read => read?.metadata.name === name)) {
    cloudCreateError.value = t('Проект с таким именем уже существует.')
    return
  }
  if (new TextEncoder().encode(name).length > 512) {
    cloudCreateError.value = createWords.value.invalid
    return
  }
  const controller = new AbortController()
  cloudCreateController = controller
  cloudCreateBusy.value = true
  try {
    const created = await session.createCloudProject(name, controller.signal, project ? {
        goal: project.infinite ? null : project.goal ?? null, unit: project.unit ?? 'symbols',
        deadline: project.deadline ?? null, personal_goal: project.personal_goal ?? 0,
        work_method: project.work_method === 'app' ? 'app' : 'manual', stages_enabled: project.stages_enabled,
        auto_freeze: project.auto_freeze, streak_enabled: project.streak_enabled,
    } : undefined, project?.total ?? 0, project?.cover_image)
    if (controller.signal.aborted || session.status !== 'unlocked') return
    if (created.coverRejected) {
      // Replace the generic quota notice from the transport with the verified result.
      const copy = storageCopy(locale.language)
      const generic = notifications.notifications.find(item => item.kind === 'error' && item.message === copy.rejected)
      if (generic) notifications.dismiss(generic.id)
      notifications.warning(copy.coverRejected)
    }
    planOpen.value = false
    cloudProjectName.value = ''
    search.value = ''
    statusFilter.value = 'all'
    cloudCreateSaved.value = true
    cloudCatalogOpen.value = true
    await loadCloudCatalog()
    if (project && !controller.signal.aborted && session.status === 'unlocked'
      && cloudProjects.value?.cloud_project_ids.includes(created.projectId)) await openProject(created.projectId)
  } catch (cause) {
    if (controller.signal.aborted || session.status !== 'unlocked') return
    if (cause instanceof BrowserCloudReadError && cause.code === 'duplicate_project_name') {
      cloudCreateError.value = t('Проект с таким именем уже существует.')
    } else if (quotaExceeded(cause)) {
      cloudCreateError.value = storageCopy(locale.language).rejected
    } else if (cause instanceof ApiError && cause.code === 'cloud_project_limit_reached') {
      cloudCreateError.value = createWords.value.limit
    } else if (cause instanceof ApiError && cause.code === 'sync_transport_mode_incompatible') {
      cloudCreateError.value = createWords.value.unavailable
    } else if (cause instanceof BrowserPersistenceError && cause.code === 'writer_busy') {
      cloudCreateError.value = words.value.writerBusy
    } else {
      cloudCreateError.value = createWords.value.failed
    }
  } finally {
    if (cloudCreateController === controller) {
      cloudCreateController = null
      cloudCreateBusy.value = false
      refresh()
    }
  }
}

function toggleCloudCatalog(): void {
  cloudCatalogOpen.value = !cloudCatalogOpen.value
  if (cloudCatalogOpen.value) void loadCloudCatalog()
}

function safeError(value: unknown, action: 'login' | 'unlock'): string {
  if (value instanceof BrowserPersistenceError) {
    if (value.code === 'writer_busy') return words.value.writerBusy
    if (value.code === 'corrupt_record') return t('Хранилище проектов повреждено.')
    if (value.code === 'account_mismatch') return t('Сеанс аккаунта изменился. Войдите снова.')
    return words.value.storageUnavailable
  }
  if (value instanceof KeyNotProvisionedError) return t('Для этого аккаунта нужно настроить сквозное шифрование.')
  if (value instanceof StaleAuthContextError) return t('Сеанс аккаунта изменился. Войдите снова.')
  if (value instanceof ApiError && value.status === 401) return t('Сеанс аккаунта истёк. Войдите снова.')
  if (value instanceof ApiError && value.code === 'legal_document_version_changed') return words.value.stale
  if (value instanceof ApiError) return words.value.connectionFailed
  if (value instanceof CryptoError && value.code === 'decrypt_failed') return words.value.badPassword
  return action === 'unlock' ? t('Произошла непредвиденная ошибка.') : t('Не удалось войти.')
}

async function act(action: 'login' | 'unlock' | 'lock' | 'logout', operation: () => Promise<unknown>): Promise<void> {
  if (busy.value) return
  if ((action === 'lock' || action === 'logout') && reader.value && !reader.value.canLeave()) return
  if ((action === 'lock' || action === 'logout') && workspaceOpen.value && !workspace.value?.canLeave()) return
  if (action === 'lock' || action === 'logout') { resetSyncSetup(); resetCloudCreate(); workspaceOpen.value = false; selectedCloudProject.value = null }
  busy.value = true
  error.value = null
  legalStale.value = false
  try { await operation() }
  catch (cause) {
    legalStale.value = cause instanceof ApiError && cause.code === 'legal_document_version_changed'
    error.value = safeError(cause, action === 'unlock' ? 'unlock' : 'login')
  }
  finally {
    refresh()
    busy.value = false
  }
}

async function signIn(): Promise<void> {
  const input = accountPasswordInput.value
  if (!input || !input.value || !username.value) return
  const password = input.value
  input.value = ''
  clearCloudCatalog()
  if (busy.value) return
  busy.value = true
  error.value = null
  needsProvisioning.value = false
  try {
    if (remember.value) await session.login(username.value, password, locale.language, true)
    else await session.login(username.value, password, locale.language)
  } catch (cause) {
    if (cause instanceof KeyNotProvisionedError) {
      needsProvisioning.value = true
      return
    }
    const message = loginErrorMessage(cause)
    error.value = message ? t(message) : safeError(cause, 'login')
  } finally {
    refresh()
    busy.value = false
  }
}
function acceptLegal(confirmed: Record<string, boolean>): Promise<void> {
  const required = session.legalDocuments.filter(document => document.mandatory)
  if (!required.length || !required.every(document => confirmed[document.document_id] === true)) return Promise.resolve()
  return act('login', async () => {
    try {
      await session.acceptLegalDocuments(locale.language, required.map(confirmationFor))
    } catch (cause) {
      if (!(cause instanceof KeyNotProvisionedError)) throw cause
      needsProvisioning.value = true
    }
  })
}
async function provisionEncryption(): Promise<void> {
  const input = provisioningPasswordInput.value
  const confirm = provisioningConfirmInput.value
  if (!input || !input.value || !confirm || !confirm.value) return
  if (input.value !== confirm.value) { provisioningError.value = t('Пароли не совпадают.'); return }
  if (provisioningBusy.value) return
  provisioningBusy.value = true
  provisioningError.value = null
  const password = input.value
  input.value = ''
  confirm.value = ''
  try {
    const result = await session.provision(password)
    recoveryKey.value = result.recoveryKey
    needsProvisioning.value = false
    refresh()
  } catch (cause) {
    provisioningError.value = safeError(cause, 'unlock')
  } finally {
    provisioningBusy.value = false
    refresh()
  }
}

function unlock(): Promise<void> {
  const input = encryptionPasswordInput.value
  if (!input || !input.value) return Promise.resolve()
  const password = input.value
  input.value = ''
  return act('unlock', () => trust.value ? session.unlock(password, 'save') : session.unlock(password))
}
function lock(): Promise<void> { trust.value = false; return act('lock', () => session.lock()) }
function logout(): Promise<void> { trust.value = remember.value = false; return act('logout', () => session.logout()) }
function toggleWorkspace(): void {
  if (workspaceOpen.value && !workspace.value?.canLeave()) return
  workspaceOpen.value = !workspaceOpen.value
}

watch(folderDraft, () => { catalogFailure.value = false }, {flush: 'sync'})
watch([status, cloudProjects, syncMode], async ([state, projects, mode], _, onCleanup) => {
  emptyCatalog.value = null
  loadingEmptyCatalog.value = false
  if (state !== 'unlocked' || mode !== 3 || projects?.cloud_project_count !== 0 || !cloudCatalogController) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const signal = AbortSignal.any([controller.signal, cloudCatalogController.signal])
  loadingEmptyCatalog.value = true
  try {
    const read = await session.readEmptyCatalog(signal)
    if (!signal.aborted) emptyCatalog.value = read
  } catch {
    if (!signal.aborted) cloudCatalogError.value = words.value.connectionFailed
  } finally {
    if (!controller.signal.aborted) loadingEmptyCatalog.value = false
  }
})

watch([status, cloudProjects], ([nextStatus, projects]) => {
  if (nextStatus === 'unlocked' && projects?.cloud_project_ids.length && cloudCatalogOpen.value && cloudCatalogController) {
    void loadCloudProjectMetadata(projects.cloud_project_ids, cloudCatalogController, cloudCatalogGeneration, manualCatalogRequest === cloudCatalogController)
  }
})

onBeforeUnmount(() => {
  finishCatalogSync(false)
  resetSyncSetup()
  resetCloudCreate()
  clearCloudCatalog()
  if (accountPasswordInput.value) accountPasswordInput.value.value = ''
  if (encryptionPasswordInput.value) encryptionPasswordInput.value.value = ''
  unsubscribeRevoked?.()
  if (!props.session) void session.dispose().catch(() => undefined)
})

const unsubscribeRevoked = session.onRevoked?.(refresh)

watch(() => props.workspacePage, workspacePage => {
  if (workspacePage && session.status === 'unlocked' && !cloudCatalogOpen.value) {
    cloudCatalogOpen.value = true
    void loadCloudCatalog()
  }
}, { immediate: true })

watch(status, next => {
  legalOpen.value = next === 'legal_required'
  legalStale.value = false
  if (next === 'unlocked') recoveryKey.value = null
  emit('statusChange', next)
  if (next === 'unlocked') void checkSyncMode()
  else { resetSyncSetup(); resetCloudCreate() }
  if (next === 'logged_out' || next === 'legal_required' || (props.session && next !== 'unlocked')) clearCloudCatalog()
}, { immediate: true })
const refreshingProjects = computed(() => cloudCatalogBusy.value || loadingEmptyCatalog.value
  || cloudProjects.value?.cloud_project_ids.some(id => cloudProjectMetadataLoading.value[id]) === true)
// Wait for the saved order and filters too, so cards appear in their final positions.
const preparingCatalog = computed(() => refreshingProjects.value
  || (!!preferences && !preferences.snapshot.value && !preferences.failed.value))
const pauseError = ref<string | null>(null)
// Refresh the quota and pause state without resetting the project behind Settings.
async function refreshSelection() {
  const signal = cloudCatalogController?.signal
  if (!signal || signal.aborted || selectionLoading.value || syncChanging.value || status.value !== 'unlocked') return
  const generation = cloudCatalogGeneration
  selectionLoading.value = true
  selectionFailed.value = false
  try {
    const next = await session.listCloudProjects(signal)
    if (!signal.aborted && generation === cloudCatalogGeneration && session.status === 'unlocked') {
      cloudCatalogError.value = null
      cloudProjects.value = next
    }
  } catch (reason) {
    if (signal.aborted || generation !== cloudCatalogGeneration) return
    if (reason instanceof StaleAuthContextError || (reason instanceof ApiError && reason.status === 401)) {
      refresh()
      clearCloudCatalog()
      return
    }
    selectionFailed.value = true
  } finally {
    if (generation === cloudCatalogGeneration) selectionLoading.value = false
  }
}
const projectRefreshError = computed(() => selectionFailed.value ? words.value.connectionFailed : pauseError.value || cloudCatalogError.value || (cloudProjects.value?.cloud_project_ids
  .some(id => cloudProjectMetadataError.value[id]) ? t('Не удалось загрузить проекты') : null))

// Web writes go directly to the server. An explicit refresh waits for the
// existing catalog and verified history reads, with no second polling loop.
const notifications = useNotificationsStore()
const manualRefresh = ref<string | null>(null)
const syncUnavailable = computed(() => !!notifications.activeSync || refreshingProjects.value
  || busy.value || syncBusy.value || selectionLoading.value || syncChanging.value || catalogSaving.value || cloudCreateBusy.value)
function synchronizeAll() {
  if (syncUnavailable.value || session.status !== 'unlocked' || selectedCloudProject.value) return
  const notice = notifications.beginSync()
  if (!notice) return
  notice.syncPhase = 'refresh'
  manualRefresh.value = notice.id
  void loadCloudCatalog()
}
function finishCatalogSync(verified: boolean) {
  verified = verified && !formatWarning.value
  if (!manualRefresh.value) return
  const notice = notifications.activeSync
  if (notice?.id === manualRefresh.value) {
    notice.kind = verified ? 'success' : 'warning'
    notice.message = formatWarning.value ?? t(verified ? 'Обмен изменениями завершён' : 'Часть изменений ещё не синхронизирована.')
    notice.syncPhase = 'finished'
    session.diagnostics?.record('sync', 'sync_phase', verified ? 'succeeded' : 'failed', undefined,
      { count: cloudProjects.value?.cloud_project_count ?? 0 }, verified ? 'info' : 'warning')
  }
  manualRefresh.value = null
}
// Expose verified names only for the current unlocked catalog. A failed
// refresh must not present an older snapshot as a successful inspection.
const capacity = computed(() => selectionLoading.value || selectionFailed.value ? null : cloudProjects.value && ({
  used: cloudProjects.value.cloud_project_count, limit: cloudProjects.value.max_cloud_projects,
}))
const paused = ref<Set<string>>()
const syncChanging = ref(false)
watch([manualRefresh, refreshingProjects, paused, projectRefreshError], ([id, loading, pauses, error]) => {
  if (!id || loading) return
  const ids = cloudProjects.value?.cloud_project_ids
  if (ids && !pauses && !error && session.status === 'unlocked') return
  finishCatalogSync(session.status === 'unlocked' && !error && !!ids &&
    (ids.length ? ids.every(id => cloudProjectMetadata.value[id]?.projectId === id) : !!emptyCatalog.value))
}, { flush: 'post' })
function syncEnabled(id: string) {
  if (!paused.value || !cloudProjects.value?.cloud_project_ids.includes(id)) return undefined
  return !paused.value.has(id)
}
let pauseGeneration = 0
watch([cloudProjects, status, () => props.workspacePage], async ([projects, state], _, cleanup) => {
  const generation = ++pauseGeneration
  pauseError.value = null
  paused.value = undefined
  syncChanging.value = false
  if (!projects || state !== 'unlocked' || !props.workspacePage) return
  const controller = new AbortController()
  cleanup(() => controller.abort())
  try {
    const ids = await session.projectPauses(controller.signal)
    if (generation === pauseGeneration) paused.value = new Set(ids)
  } catch {
    if (!controller.signal.aborted) pauseError.value = words.value.connectionFailed
  }
}, {immediate:true, flush:'sync'})
async function changeSync(id: string, enabled: boolean) {
  const generation = pauseGeneration
  const signal = cloudCatalogController?.signal
  if (!signal || syncChanging.value || syncEnabled(id) === undefined) throw new Error('unavailable')
  syncChanging.value = true
  try {
    const ids = await session.changeProjectPause(id, !enabled, signal)
    if (generation === pauseGeneration) paused.value = new Set(ids)
  } finally {
    if (generation === pauseGeneration) syncChanging.value = false
  }
}
const accountProjects = computed(() => {
  if (status.value !== 'unlocked' || !cloudProjects.value || cloudCatalogBusy.value || cloudCatalogError.value) return null
  if (selectionLoading.value || selectionFailed.value) return []
  return cloudProjects.value.cloud_project_ids.map(projectId => {
    const read = cloudProjectMetadata.value[projectId]
    const loading = cloudProjectMetadataLoading.value[projectId]
    const error = cloudProjectMetadataError.value[projectId]
    return { projectId, name: read?.metadata.name ?? null, origin: 'remote' as const, metadata: !loading && !error ? read?.metadata : undefined,
      status: loading ? 'loading' : error || !read ? 'blocked' : 'active', error }
  })
})
async function inspectProject(id: string) {
  if (!cloudCatalogController || refreshingProjects.value || !accountProjects.value?.some(row => row.projectId === id)) return
  await loadCloudProjectMetadata([id], cloudCatalogController, cloudCatalogGeneration, true)
}
const gameReader = ref<{ refreshDisabled: boolean; refreshSection(): Promise<void> } | null>(null)
const refreshDisabled = computed(() => busy.value || refreshingProjects.value || catalogSaving.value
  || cloudCreateBusy.value || !!gameReader.value?.refreshDisabled || !!reader.value?.refreshDisabled || (!!selectedCloudProject.value && !reader.value))
async function refreshSection() {
  if (refreshDisabled.value) return
  if (reader.value) await reader.value.refreshSection()
  else if (gameReader.value) await gameReader.value.refreshSection()
  else await requestCatalog(true)
}
async function loadStreak(signal: AbortSignal): Promise<GlobalStreakSummary | null> {
  signal.throwIfAborted()
  const opened = new Date()
  const catalog = cloudCatalogController
  const projects = cloudProjects.value
  const id = gameSource.value
  if (!props.workspacePage || session.status !== 'unlocked' || !catalog || !projects
    || (!id && projects.cloud_project_count !== 0)) throw new Error('unavailable')
  const active = AbortSignal.any([signal, catalog.signal])
  // Read the account without replacing an open project, running calendar
  // actions or using the catalog's cached transport.
  const [read, { values }] = await Promise.all([
    id ? session.readCloudProject(id, active, 'recovery') : session.readEmptyCatalog(active),
    session.preferences(active),
  ])
  active.throwIfAborted()
  if (session.status !== 'unlocked' || projects !== cloudProjects.value) throw new Error('unavailable')
  if (!read.game) return null
  return globalStreakView(read.game, writingDate(opened, values.start_day_time),
    values.global_streak !== false, values.game_mode !== false, opened)
}

async function loadSearch(signal: AbortSignal, retry = false) {
  // Retrying a failed catalog must keep the active editor mounted. The shell
  // waits for the refreshed reads before rebuilding the search index.
  signal.throwIfAborted()
  if (retry && props.workspacePage && status.value === 'unlocked' && projectRefreshError.value) {
    await refreshSelection()
    signal.throwIfAborted()
  }
  const catalog = cloudCatalogController
  const projects = cloudProjects.value
  if (!props.workspacePage || status.value !== 'unlocked' || !catalog || !projects || cloudCatalogError.value
    || refreshingProjects.value || selectionFailed.value || selectionLoading.value) throw new Error('unavailable')
  const active = AbortSignal.any([signal, catalog.signal])
  const { loadWebSearch } = await import('@/search/web')
  active.throwIfAborted()
  const result = await loadWebSearch(projects.cloud_project_ids, toRaw(cloudProjectMetadata.value), session, active,
    reader.value?.searchRecovery())
  active.throwIfAborted()
  if (projects !== cloudProjects.value || session.status !== 'unlocked') throw new Error('unavailable')
  return result
}

defineExpose({ refreshDisabled, refreshSection, loadSearch, loadStreak, notificationHost, selectionLoading, refreshSelection, capacity, syncEnabled, syncChanging, changeSync, accountProjects, inspectProject, noProjects: computed(() => words.value.noCloudProjects), busy, error, connectedUsername, refreshingProjects, projectRefreshError, loadCloudCatalog, lock, logout, newProject, showProjects, locationInSection, restoreSection, canLeave, globalStreak, projectResource, projectOpen })
</script>

<template>
  <section :class="workspacePage && !selectedCloudProject && section === 'project' ? 'web-projects projects-workspace' : workspacePage ? (section === 'game' ? 'web-projects game-workspace' : 'web-projects') : 'settings-card'" :aria-label="resourceKind || (workspacePage && selectedCloudProject && (section === 'project' || section === 'texts')) ? t('Проект') : undefined" :aria-labelledby="resourceKind || (workspacePage && selectedCloudProject && (section === 'project' || section === 'texts')) ? undefined : 'browser-cloud-account-title'" data-testid="browser-cloud-account">
    <ProjectsHeader :phone="phoneCatalog" v-if="workspacePage && !selectedCloudProject && section === 'project'" heading-id="browser-cloud-account-title"
      :local-sync-available="status === 'unlocked'" :sync-disabled="syncUnavailable"
      :sync-all-running="!!manualRefresh" @sync="synchronizeAll"
      :allow-create="!partialHistory && status === 'unlocked' && syncMode === 3" :creating="busy || cloudCreateBusy"
      :allow-folder="!partialHistory && (!!catalog || loadingEmptyCatalog)" :saving-folder="catalogSaving || loadingEmptyCatalog" @create="newProject"
      @folder="editFolder(newFolderId(), '')">
      <template #notifications>
        <div v-if="phoneCatalog" ref="notificationHost" class="phone-notifications" />
      </template>
    </ProjectsHeader>
    <GameHeader v-else-if="workspacePage && section === 'game'" heading-id="browser-cloud-account-title" />
    <div v-else-if="!workspacePage" class="settings-card__heading">
      <div><h2 id="browser-cloud-account-title">{{ t('Облачная синхронизация') }}</h2></div>
      <p v-if="!props.session">{{ t('Веб-приложение') }} · {{ words.cloudProjects }}</p>
    </div>
    <p v-if="status === 'unlocked' && formatWarning && !withheldList" role="status">{{ formatWarning }}</p>
    <p :data-status="status" :hidden="workspacePage && status === 'unlocked'" aria-live="polite">
      <template v-if="status === 'logged_out'">{{ t('Войдите в аккаунт') }}</template>
      <template v-else-if="status === 'legal_required'">{{ words.legalRequired }}</template>
      <template v-else-if="status === 'authenticated'">{{ t('Подключён аккаунт') }}<template v-if="connectedUsername"> · <strong>{{ connectedUsername }}</strong></template></template>
      <template v-else-if="status === 'locked'">{{ t('Ключ шифрования заблокирован. Введите пароль шифрования.') }}</template>
      <template v-else>{{ words.unlocked }}</template>
    </p>
    <p v-if="connectedUsername && !workspacePage && status !== 'authenticated'" style="text-align: center">{{ t('Подключён аккаунт') }}: <strong>{{ connectedUsername }}</strong></p>
    <p v-if="error" role="alert">{{ error }}</p>
    <form v-if="status === 'logged_out'" class="browser-cloud-account__inputs" @submit.prevent="signIn">
      <label>{{ t('Имя пользователя или e-mail') }} <input v-model="username" autocomplete="username" /></label>
      <label>{{ t('Пароль аккаунта') }} <input ref="accountPasswordInput" type="password" autocomplete="current-password" required /></label>
      <label v-if="props.session" class="browser-preference"><input v-model="remember" type="checkbox" /> {{ t('Запомнить меня') }}</label>
      <button class="nf-button" type="submit" :disabled="busy || !username">{{ t('Войти в облачный аккаунт') }}</button>
      <WebRegistrationLink v-if="props.session" />
      <RouterLink v-if="props.session" :to="{ name: 'web-password-reset' }">{{ t('Восстановление пароля') }}</RouterLink>
    </form>
    <div v-else-if="status === 'legal_required'" class="browser-cloud-account__legal">
      <button class="nf-button" type="button" aria-haspopup="dialog" data-open-legal-review :disabled="busy" @click="legalOpen = true">
        {{ cloudLegalCopy[locale.language].open }}
      </button>
      <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
      <CloudLegalReviewDialog v-if="legalOpen" :documents="session.legalDocuments" :busy="busy" :error="error"
        :stale="legalStale" @accept="acceptLegal" @close="legalOpen = false" />
    </div>
    <div v-else class="browser-cloud-account__inputs">
      <p v-if="!props.session" class="browser-cloud-account__online-policy">{{ words.onlineOnly }}</p>
      <button v-if="!props.session" class="nf-button nf-button--secondary" type="button" :disabled="busy || cloudCatalogBusy" data-testid="cloud-catalog-toggle" @click="toggleCloudCatalog">
        {{ cloudCatalogOpen ? t('Скрыть') : words.cloudProjects }}
      </button>
      <div v-if="props.session && status === 'unlocked' && syncMode !== 3 && !selectedCloudProject" class="browser-cloud-account__create">
        <p v-if="syncBusy" role="status">{{ setupWords.busy }}</p>
        <p v-else-if="syncError" role="alert">{{ syncError }}</p>
        <p v-else-if="syncMode !== null">{{ cloudProjects?.cloud_project_count ? unpublished[locale.language] : setupWords.hint }}</p>
        <button v-if="!syncBusy" class="nf-button" type="button" :disabled="busy" data-testid="cloud-sync-setup"
          @click="checkSyncMode(syncMode !== null && cloudProjects?.cloud_project_count === 0)">{{ syncMode === null || cloudProjects?.cloud_project_count ? t('Повторить') : setupWords.action }}</button>
      </div>
      <form v-if="status === 'unlocked' && (!props.session || syncMode === 3) && !workspacePage" class="browser-cloud-account__inputs browser-cloud-account__create"
        data-testid="cloud-project-create" :aria-label="createWords.title" @submit.prevent="createCloudProject()">
        <label>{{ createWords.name }} <input v-model="cloudProjectName" required :disabled="cloudCreateBusy || busy" /></label>
        <button class="nf-button" type="submit" :disabled="cloudCreateBusy || busy || !cloudProjectName.trim()">{{ createWords.title }}</button>
        <p v-if="cloudCreateBusy" role="status">{{ createWords.saving }}</p>
        <p v-else-if="cloudCreateSaved" role="status">{{ createWords.saved }}</p>
        <p v-if="cloudCreateError" role="alert">{{ cloudCreateError }}</p>
      </form>
      <ProjectCreateDialog v-if="workspacePage && status === 'unlocked' && planOpen" open cloud-plan
        :global-streak-enabled="globalStreak?.enabled ?? streakEnabled" :game-mode-enabled="gameEnabled && !!preferences?.snapshot.value" :planning-date="planningDay"
        :initial-name="cloudProjectName" :submitting="cloudCreateBusy" :api-error="cloudCreateError"
        @submit="createCloudProject" @close="planOpen = false" />
      <StatePanel v-if="workspacePage && section === 'game' && !gameEnabled" data-testid="game-disabled"
        :title="t('Игровой режим отключён')"
        :message="t('Включите игровой режим в настройках, чтобы получать опыт, монеты и испытания.')"
        :icon="sparklesOutline" />
      <section v-else-if="workspacePage && selectedCloudProject" class="web-projects__detail">
        <BrowserCloudProjectRead :checkpoint="checkpoint" :initial-progress-stage="progressStages.get(selectedCloudProject)"
          @progress-stage="id => selectedCloudProject && progressStages.set(selectedCloudProject, id)"
          @back="showProjects" ref="reader" :cover-image="coverFor(selectedCloudProject)" @cover="(id, blob, url) => covers[id] = { blob, url }" :key="selectedCloudProject + readerGeneration" :initial-stage="initialStage" :project-origin="projectOrigin" :project-id="selectedCloudProject" :initial-document="initialDocument" :initial-edit-cursor="initialEditCursor" :session="session" auto-open-recovery workspace :game-only="section === 'game'" :section="section" @updated="cloudProjectMetadata[$event.projectId] = $event" @navigate="emit('navigate', $event)" @invalidated="refresh(); clearCloudCatalog()" />
      </section>
      <section v-else-if="workspacePage && cloudCatalogOpen && section === 'game'" class="web-projects__detail" data-testid="account-game-page">
        <StatePanel v-if="refreshingProjects" :title="t('Загружаем с сервера…')" loading />
        <BrowserCloudProjectRead ref="gameReader" v-else-if="gameSource || (cloudProjects?.cloud_project_count === 0 && syncMode === 3)" @account-updated="emptyCatalog = $event" :key="gameSource" :project-id="gameSource" :session="session"
          auto-open-recovery workspace game-only section="game" @updated="cloudProjectMetadata[$event.projectId] = $event" @invalidated="refresh(); clearCloudCatalog()" />
        <template v-else>
          <StatePanel :title="cloudCatalogError || (cloudProjects?.cloud_project_count === 0 ? words.noCloudProjects : t('Нет данных'))" />
          <button type="button" class="nf-button" @click="loadCloudCatalog">{{ t('Повторить загрузку') }}</button>
        </template>
      </section>
      <StatePanel v-else-if="withheldList && formatWarning" role="status" data-testid="withheld-materials" :title="formatWarning" />
      <ProjectResourceHubPage class="web-projects__resources" v-else-if="resourceKind && cloudCatalogOpen" data-testid="server-cloud-project-catalog"
        :key="resourceKind" :cloud="{ kind: resourceKind, search: resourceSearch[resourceKind], projects: resourceProjects, loading: refreshingProjects, error: cloudCatalogError }"
        @search="resourceSearch[resourceKind] = $event" @open="openProject" />
      <TextsList v-else-if="workspacePage && cloudCatalogOpen && section === 'texts'" cloud data-testid="server-cloud-project-catalog"
        :items="refreshingProjects ? [] : textItems" :loading="refreshingProjects"
        :error="cloudCatalogError || (Object.keys(cloudProjectMetadataError).length ? t('Не удалось загрузить проекты') : null)"
        @retry="loadCloudCatalog" @open="openProject" />
      <StatePanel v-else-if="workspacePage && cloudCatalogOpen && preparingCatalog"
        data-testid="project-catalog-loading" :title="t('Загружаем проекты')" loading />
      <section v-else-if="workspacePage && cloudCatalogOpen" class="web-projects__catalog" :class="{ 'phone-catalog': phoneCatalog }" :aria-label="t('Проекты')" data-testid="server-cloud-project-catalog">
        <p v-if="cloudCreateSaved" role="status">{{ createWords.saved }}</p>
        <WorkspaceSummaries v-if="section === 'project'" class="web-summaries" :phone="phoneCatalog"
          :symbols="writingActivity?.at(-1)?.symbols" :activity="writingActivity" :global-streak="globalStreak" :load-streak="loadStreak" />
        <ProjectToolbar :phone="phoneCatalog" :compact="compact" @toggle-layout="toggleLayout" v-if="!section || section === 'project'" v-model:search="search" :status="statusFilter" :sort="sort"
          @update:status="changeFilter($event,sort)" @update:sort="changeFilter(statusFilter,$event)" />
        <div v-else class="project-toolbar">
          <label class="search-field">
            <IonIcon :icon="searchOutline" aria-hidden="true" />
            <input v-model="search" type="search" :placeholder="t('Поиск проектов')" :aria-label="t('Поиск проектов')" />
          </label>
        </div>
        <p v-if="preferences?.failed.value" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
        <ProjectResults :count="visibleProjects.length" :loading="false" :error="cloudCatalogError"
          :has-filters="!!search.trim() || statusFilter !== 'all'" :has-folders="!!folders.length"
          :unavailable="section === 'project' && syncMode === 3 ? undefined : words.noCloudProjects"
          @create="newProject" @reset="search = ''; changeFilter('all',sort)" @retry="loadCloudCatalog">
          <div class="project-folders" :class="{ 'compact-cards': compactCards }">
            <section v-for="group in projectGroups" :key="group.id ?? 'unfiled'" class="project-folder" @dragover="draggedId && $event.preventDefault()" @drop.prevent="dropCard($event,group.id)" :data-folder-id="group.id ?? ''">
              <header v-if="folders.length" class="project-folder__header">
                <h2 class="project-folder__title">
                  <IonIcon :icon="folderOpenOutline" aria-hidden="true" />
                  <span>{{ group.name }}</span>
                </h2>
                <div v-if="group.id">
                  <button
                    class="project-folder__toggle"
                    type="button"
                    :aria-label="isFolderCollapsed(group.id) ? t('Развернуть папку') : t('Свернуть папку')"
                    :title="isFolderCollapsed(group.id) ? t('Развернуть папку') : t('Свернуть папку')"
                    @click="toggleFolder(group.id)"
                  >
                    <IonIcon :icon="isFolderCollapsed(group.id) ? chevronForwardOutline : chevronDownOutline" aria-hidden="true" />
                  </button>
                  <button type="button" :disabled="partialHistory" @click="editFolder(group.id, group.name)">{{ t('Переименовать') }}</button>
                  <button type="button" :disabled="partialHistory" class="project-folder__delete" @click="deleteFolder(folders.find((folder) => folder.id === group.id)!)">{{ t('Удалить папку') }}</button>
                </div>
              </header>
              <TransitionGroup v-if="!isFolderCollapsed(group.id)" tag="div" class="project-grid" :aria-label="group.name">
                <article v-for="{ id, card, name } in group.projects" :key="id" class="project-card"
                  :data-project-id="id" :draggable="canDrag" @dragstart="dragCard($event,id)" @dragend="draggedId = undefined"
                  @contextmenu.prevent="projectContext = { id, x: $event.clientX, y: $event.clientY }"
                  :class="[card && `project-card--${card.project.status.replaceAll(' ', '-')}`, { 'project-card--with-cover': card?.project.cover_image, 'project-card--sortable': catalog && (sort === 'manual' || folders.length) }]">
                  <button :ref="element => registerProjectTile(id, element)" type="button"
                    class="project-card__link" :class="{ 'project-card__link--with-cover': card?.project.cover_image }" :data-cloud-project-id="id"
                    :aria-label="t('Открыть проект') + ': ' + name" @click="openProject(id)">
                    <img v-if="card?.project.cover_image" class="project-card__cover" :src="card.project.cover_image" alt="" />
                    <ProjectCardContent v-if="card" :compact="phoneCatalog && compact" :project="card.project" :status-label="t(card.status)" :progress="cardPercentage(card.progress)"
                      :is-overdue="card.overdue" :stage-count="card.stageCount">
                      <StreakBadge v-if="card.streak" class="project-card__streak" :length="card.streak.length"
                        :status="card.streak.status" scope="project" compact />
                    </ProjectCardContent>
                    <span v-else class="project-card__content">
                      <strong>{{ name }}</strong>
                      <small v-if="cloudProjectMetadataError[id] === 'metadata_missing'">{{ unpublished[locale.language] }}</small>
                      <small v-else>{{ t('Повторить загрузку') }}</small>
                    </span>
                  </button>
                  <button v-if="catalog && (sort === 'manual' || folders.length)" class="project-card__drag-handle"
                    type="button" :title="t('Свободный порядок')" :aria-label="t('Свободный порядок') + ': ' + name" :disabled="catalogSaving"
                    @pointerdown.stop.prevent="startMove($event,id)" @contextmenu.stop><span aria-hidden="true">⠿</span></button>
                </article>
              </TransitionGroup>
              <p v-if="!isFolderCollapsed(group.id) && !group.projects.length" class="project-folder__empty">{{ t('Перетащите проект за правый верхний угол карточки или добавьте его через контекстное меню правой кнопки мыши.') }}</p>
            </section>
          </div>
        </ProjectResults>
        <p v-if="catalogFailure === 'changed'" role="alert">{{ t('Структура проектов изменилась. Проверьте обновлённый список и повторите действие, если оно ещё нужно.') }}</p>
        <p v-else-if="catalogFailure" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
        <FolderDialog :api-error="catalogFailure ? t('Не удалось сохранить изменения.') : ''" :open="!!folderDraft" :initial-name="folderDraft?.name" :submitting="catalogSaving"
          @close="folderDraft = null" @submit="folderDraft && writeCatalog({kind:'folder', id:folderDraft.id, name:$event})" />
        <ContextActionMenu :open="!!projectActions.length" :actions="projectActions" :label="t('Действия проекта')"
          :x="projectContext?.x ?? 0" :y="projectContext?.y ?? 0" @close="projectContext = null" @select="selectProjectAction" />
      </section>
      <section v-else-if="!props.session && cloudCatalogOpen" class="browser-cloud-account__catalog" :aria-label="words.cloudProjects" data-testid="server-cloud-project-catalog">
        <div class="browser-cloud-account__catalog-heading">
          <h3>{{ words.cloudProjects }}</h3>
          <button class="nf-button nf-button--secondary" type="button" :disabled="cloudCatalogBusy" @click="loadCloudCatalog">{{ words.refreshProjects }}</button>
        </div>
        <p v-if="cloudCatalogBusy" role="status">{{ t('Загружаем с сервера…') }}</p>
        <p v-if="cloudCatalogError" role="alert">{{ cloudCatalogError }}</p>
        <template v-if="cloudProjects">
          <p>{{ words.projectCount.replace('{count}', String(cloudProjects.cloud_project_count)).replace('{limit}', String(cloudProjects.max_cloud_projects)) }}</p>
          <p v-if="cloudProjects.cloud_project_ids.length === 0">{{ words.noCloudProjects }}</p>
          <ul v-else>
            <li v-for="id in cloudProjects.cloud_project_ids" :key="id">
              <code>{{ id }}</code>
              <p v-if="status === 'unlocked' && cloudProjectMetadataLoading[id]" role="status">{{ t('Загружаем с сервера…') }}</p>
              <p v-else-if="status === 'unlocked' && cloudProjectMetadataError[id]" role="alert">{{ cloudProjectMetadataError[id] }}</p>
              <p v-else-if="status === 'unlocked' && cloudProjectMetadata[id]">
                {{ cloudProjectMetadata[id]!.metadata.name }}
                <span v-if="cloudProjectMetadata[id]!.metadata.cover_reference"> · {{ t('Обложка') }}: {{ cloudProjectMetadata[id]!.metadata.cover_reference!.blob_id }}</span>
                <span v-else> · —</span>
              </p>
              <button class="nf-button nf-button--secondary" type="button" :disabled="status !== 'unlocked'" :data-cloud-project-id="id" @click="selectedCloudProject = id">{{ words.openCloudProject }}</button>
            </li>
          </ul>
          <p>{{ words.projectIdsOnly }}</p>
          <BrowserCloudProjectRead v-if="selectedCloudProject && status === 'unlocked'" :key="selectedCloudProject" :project-id="selectedCloudProject" :session="session" :auto-open-recovery="true" @invalidated="refresh(); clearCloudCatalog()" />
        </template>
      </section>
      <form v-if="needsProvisioning" class="browser-cloud-account__inputs" @submit.prevent="provisionEncryption">
        <p>{{ t('Создать ключ шифрования') }}</p>
        <label>{{ t('Пароль шифрования') }} <input ref="provisioningPasswordInput" type="password" autocomplete="new-password" required /></label>
        <label>{{ t('Повторите пароль') }} <input ref="provisioningConfirmInput" type="password" autocomplete="new-password" required /></label>
        <button class="nf-button" type="submit" :disabled="provisioningBusy">{{ t('Создать ключ шифрования') }}</button>
        <p v-if="provisioningError" role="alert">{{ provisioningError }}</p>
      </form>
      <RecoveryKeyConfirmation v-else-if="recoveryKey && status !== 'unlocked'" :recovery-key-text="recoveryKey"
        :busy="busy || provisioningBusy" @confirm="recoveryKey = null" />
      <form v-else-if="status !== 'unlocked'" class="browser-cloud-account__inputs" @submit.prevent="unlock">
        <label>{{ t('Пароль шифрования') }} <input ref="encryptionPasswordInput" type="password" autocomplete="off" required /></label>
      <label v-if="props.session" class="browser-preference"><input v-model="trust" type="checkbox" /> {{ t('Доверять этому устройству') }}</label>
        <button class="nf-button" type="submit" :disabled="busy">{{ t('Разблокировать') }}</button>
      </form>
      <button v-if="status === 'unlocked' && !workspacePage" class="nf-button nf-button--secondary" type="button" data-testid="cloud-account-lock" :disabled="busy" @click="lock">{{ t('Заблокировать ключ') }}</button>
      <button v-if="status === 'unlocked' && !props.session" class="nf-button" type="button" :disabled="busy" @click="toggleWorkspace">
        {{ workspaceOpen ? t('Закрыть рабочее пространство') : words.localWorkspace }}
      </button>
      <button v-if="!workspacePage" class="nf-button nf-button--secondary" data-testid="cloud-account-logout" type="button" :disabled="busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
    </div>
    <BrowserEncryptedWorkspace v-if="status === 'unlocked' && workspaceOpen" ref="workspace" :session="session" @close="workspaceOpen = false" />
  </section>
</template>

<style scoped src="@/components/game/game-workspace.css"></style>
<style scoped src="@/components/projects/project-folders.css"></style>
<style scoped src="@/components/projects/project-card.css"></style>
<style scoped src="@/components/projects/project-catalog.css"></style>
<style scoped>
.browser-cloud-account__inputs { display: flex; flex-wrap: wrap; gap: .75rem; align-items: end; }
.browser-cloud-account__inputs label { display: grid; gap: .25rem; min-width: 14rem; }
.browser-cloud-account__legal { display: grid; gap: 1rem; }
.browser-cloud-account__create { flex-basis: 100%; }
.browser-cloud-account__online-policy { flex-basis: 100%; }
.browser-cloud-account__catalog { flex-basis: 100%; display: grid; gap: .5rem; padding: 1rem; border: 1px solid var(--nf-color-border); border-radius: .5rem; }
.browser-cloud-account__catalog-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.browser-cloud-account__catalog h3, .browser-cloud-account__catalog p { margin: 0; }
.web-projects.game-workspace { align-content: start; gap: 0; }
.web-projects { grid-template-columns: minmax(0, 1fr); display: grid; gap: var(--nf-space-4); }
.web-projects__resources { flex: 0 0 100%; min-width: 0; }
.web-projects__detail { min-width: 0; grid-template-columns: minmax(0, 1fr); }
.web-projects__catalog, .web-projects__detail { flex-basis: 100%; display: grid; justify-items: start; gap: var(--nf-space-4); }
.web-projects__detail :deep([data-testid="cloud-project-read"]:not(.detail-workspace)) { width: 100%; }
.web-summaries { width: 100%; }
.web-projects__catalog .project-toolbar { width: 100%; }
.projects-workspace, .projects-workspace .web-projects__catalog { display: block; }
@media (max-width: 48rem) {
  .web-projects.projects-workspace { padding-top: calc(4rem + env(safe-area-inset-top)); }
}
.projects-workspace .project-folders { justify-self: stretch; min-width: 0; }
.web-projects__catalog .project-card__link { width: 100%; height: 100%; padding: 0; background: transparent; text-align: start; border: 0; cursor: pointer; }
.web-projects.projects-workspace:has(.phone-notifications) {
  padding-top: calc(1rem + env(safe-area-inset-top));
}
.phone-notifications { display: flex; gap: .4rem; }
.phone-notifications :deep(.section-refresh.notification-center__trigger) { margin-right: 0; }
.phone-notifications:empty { display: none; }
.phone-notifications :deep(.notification-center__trigger) {
  position: relative;
  inset: auto;
  width: 2.75rem;
  height: 2.75rem;
}
.phone-catalog .project-grid { grid-template-columns: minmax(0, 1fr); gap: .65rem; }
.phone-catalog :deep(.results-summary) { margin: .5rem 0; font-size: .75rem; }
.phone-catalog .compact-cards .project-card__link--with-cover {
  grid-template-columns: min(27%, 104px) minmax(0, 1fr);
  gap: .65rem;
  padding: .6rem;
}
.phone-catalog .compact-cards .project-card:not(.project-card--with-cover) :deep(.project-card__content) {
  min-width: 0;
  min-height: 0;
  height: auto;
  padding: .75rem;
  overflow-wrap: anywhere;
}
.phone-catalog .compact-cards :deep(.project-card__progress-copy) { justify-content: flex-start; }
.phone-catalog .compact-cards :deep(.project-card__meta) { padding-top: .5rem; flex-wrap: wrap; }
.phone-catalog .compact-cards .project-card__drag-handle { top: .55rem; right: .55rem; }
.compact-cards .project-grid { grid-auto-rows: 1fr; }
.compact-cards .project-card { align-self: stretch; }
.compact-cards .project-card__link--with-cover {
  display: grid;
  grid-template-columns: min(30%, 128px) minmax(0, 1fr);
  align-items: center;
  padding: .75rem;
  gap: .875rem;
}
.compact-cards .project-card__link--with-cover .project-card__cover {
  object-fit: contain;
  border-radius: var(--nf-radius-sm);
}
.compact-cards .project-card__link--with-cover :deep(.project-card__content) {
  align-self: stretch;
  min-width: 0;
  height: auto;
  min-height: 0;
  padding: 0;
  overflow-wrap: anywhere;
}
.compact-cards .project-card__link--with-cover :deep(.project-card__header) {
  min-height: 2.5rem;
  flex-wrap: wrap;
  gap: .25rem;
}
.compact-cards .project-card__link--with-cover :deep(.project-card__body) { margin-top: .5rem; }
.compact-cards .project-card__link--with-cover :deep(.project-card__title-row) {
  font-size: 1.1rem;
  line-height: 1.15;
  min-height: 2.3em;
  margin-bottom: .5rem;
}
.compact-cards .project-card__link--with-cover :deep(h2) { font-size: inherit; }
.compact-cards .project-card__link--with-cover :deep(.project-card__progress-copy),
.compact-cards .project-card__link--with-cover :deep(.project-card__meta) { flex-wrap: wrap; gap: .25rem .5rem; }
.compact-cards .project-card__link--with-cover :deep(.project-card__meta) { padding-top: .75rem; }
.web-projects__catalog > small { margin-top: 1rem; }
[role="alert"] { color: var(--ion-color-danger); }
</style>
