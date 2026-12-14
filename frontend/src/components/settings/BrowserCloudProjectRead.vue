<script setup lang="ts">
import type { EmptyCatalogRead } from '@/platform/web/cloudRead'
import LotteryTicketDialog, { type LotteryDraw } from '@/components/game/LotteryTicketDialog.vue'
import { phoneLayout, useLayoutQuery } from '@/composables/useLayoutQuery'
import { progressStageId } from '@/core/projects/calculations'
import { inject, nextTick, shallowRef } from 'vue'
import { webProjectSyncKey } from './projectSync'
import { webSettingsKey } from '@/platform/web/webSettingsAdapter'
import { todayIsoDate } from '@/utils/projectPlanning'
import { combineMaps } from '@/platform/web/mapCombined'
import { mapAnnotationsForSave, mapCards, patchMapNote } from '@/platform/web/mapNotes'
import ProjectMetadataSummary from './ProjectMetadataSummary.vue'
import { progressDisplay } from '@/cloud/progressTransition'
import { progressMicros } from '@/cloud/progressCodec'
import ProjectEditDialog from '@/components/projects/ProjectEditDialog.vue'
import type { ProjectUpdate } from '@/types/api'
import { cloudMapForSave } from '@/components/notes/mindMapBridge'
import BrowserDocumentEditor from './BrowserDocumentEditor.vue'
import type { ProgressAction } from '@/platform/web/workspaceProgress'
import { IonIcon } from '@ionic/vue'
import { documentTextOutline, journalOutline, createOutline, archiveOutline, refreshOutline, checkmarkCircleOutline, trashOutline, arrowBackOutline } from 'ionicons/icons'
import { useNotificationsStore } from '@/stores/notifications'
import { progressChangeNotification } from '@/utils/progressNotifications'
import { gameHistoryMessage } from '@/utils/gameNotifications'
import StageDialog from '@/components/projects/StageDialog.vue'
import type { StageCreate, EntityUpdate } from '@/types/api'
import type { StageEdit } from '@/platform/web/stageAuthor'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { MaterialEdit } from '@/platform/web/materialAuthor'
import { presentProgress, type ProgressSettings } from '@/platform/web/progressView'
import { streakLossAfter } from '@/cloud/gameCodec'
import BrowserGameShop from './BrowserGameShop.vue'
import { gameProfile } from '@/platform/web/gameProfile'
import GameTabPanel from '@/components/game/GameTabPanel.vue'
import { initialGameTab, saveGameTab } from '@/components/game/gameTab'
import BrowserAccountGameRead from './BrowserAccountGameRead.vue'
import BrowserProjectGameRead from './BrowserProjectGameRead.vue'
import BrowserProgressRead from './BrowserProgressRead.vue'
import MapRevisionChoice from './MapRevisionChoice.vue'
import MindMapEditor from '@/components/notes/MindMapEditor.vue'
import NotesPage from '@/pages/NotesPage.vue'
import type { ProjectNotePatch } from '@/types/notes'
import StatePanel from '@/components/ui/StatePanel.vue'
import type { MindMapResponse, JsonObject } from '@/types/notes'
import { onBeforeUnmount, onMounted, ref, computed, defineAsyncComponent, watch } from 'vue'
import { countTextSymbols } from '@/utils/countTextSymbols'
import { useProgressExport } from '@/composables/useProgressExport'
import ProgressShareMenu from '@/components/projects/ProgressShareMenu.vue'
import ProjectOverview from '@/components/projects/ProjectOverview.vue'
import ProgressWorkspace from '@/components/projects/ProgressWorkspace.vue'
import StatisticsWorkspace from '@/components/projects/StatisticsWorkspace.vue'
import StageWorkspace, { type StageSort } from '@/components/projects/StageWorkspace.vue'
import { projectDetail } from '@/platform/web/projectDetail'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { BrowserProgressView } from '@/platform/web/progressView'
import { cloudDocumentForReading, cloudNoteCard, readCloudWorkspaceProject } from '@/platform/web/cloudWorkspaceReader'
import { BrowserCloudReadError, MaterialRevisionConflict, type BrowserCloudProjectRead } from '@/platform/web/cloudRead'
import { BrowserPersistenceError } from '@/platform/web/persistence'
import { BrowserReplayError, replaySame } from '@/platform/web/replayRecords'
import { useLocaleStore } from '@/stores/locale'
import type { SupportedLanguage } from '@/types/api'
const props = withDefaults(defineProps<{ checkpoint?: () => Promise<boolean>; initialProgressStage?: string; coverImage?: string | null; session: BrowserCloudAccountSession; projectId?: string; initialEditCursor?: number; initialDocument?: string; initialStage?: string; projectOrigin?: boolean; autoOpenRecovery?: boolean; workspace?: boolean; gameOnly?: boolean; section?: 'project' | 'texts' | 'notes' | 'maps' | 'game' }>(), { projectId: '' })
const emit = defineEmits<{ accountUpdated: [read: EmptyCatalogRead]; progressStage: [id: string]; cover: [id: string, blob: string, url: string]; back: []; invalidated: []; updated: [project: BrowserCloudProjectRead]; navigate: [section: NonNullable<typeof props.section>] }>()
const notifications = useNotificationsStore()
const locale = useLocaleStore(), t = locale.translate
const NFDocumentEditor = defineAsyncComponent(() => import('@/components/documents/editor/NFDocumentEditor.vue'))
const copy: Record<SupportedLanguage, { open: string; partial: string; blocked: string; network: string; register: string }> = {
  ru: { open: 'Открыть облачный проект', partial: 'Проверенные настройки проекта с сервера. Тексты, этапы, заметки и другие данные ещё не открыты.', blocked: 'Чтение заблокировано', network: 'Не удалось подключиться к серверу. Повторите попытку.', register: 'Зарегистрировать браузер для доступа к облаку' },
  en: { open: 'Open cloud project', partial: 'Verified project settings from the server. Texts, stages, Notes and other data have not been opened yet.', blocked: 'Reading is blocked', network: 'Could not connect to the server. Try again.', register: 'Register this browser for cloud access' },
  es: { open: 'Abrir proyecto en la nube', partial: 'Ajustes verificados del servidor. Los textos, etapas, notas y otros datos aún no se han abierto.', blocked: 'Lectura bloqueada', network: 'No se pudo conectar al servidor. Inténtalo de nuevo.', register: 'Registrar este navegador para acceder a la nube' },
  de: { open: 'Cloudprojekt öffnen', partial: 'Geprüfte Projekteinstellungen vom Server. Texte, Etappen, Notizen und andere Daten sind noch nicht geöffnet.', blocked: 'Lesen ist gesperrt', network: 'Keine Verbindung zum Server. Erneut versuchen.', register: 'Browser für Cloudzugriff registrieren' },
  fr: { open: 'Ouvrir le projet cloud', partial: 'Paramètres vérifiés du serveur. Les textes, étapes, notes et autres données ne sont pas encore ouverts.', blocked: 'Lecture bloquée', network: 'Connexion au serveur impossible. Réessayez.', register: 'Enregistrer ce navigateur pour accéder au cloud' },
  pt_BR: { open: 'Abrir projeto na nuvem', partial: 'Configurações verificadas do servidor. Textos, etapas, notas e outros dados ainda não foram abertos.', blocked: 'Leitura bloqueada', network: 'Não foi possível conectar ao servidor. Tente novamente.', register: 'Registrar este navegador para acessar a nuvem' },
}
const words = computed(() => copy[locale.language])
const emptyProject: Record<SupportedLanguage, string> = {
  ru: 'В проекте пока нет содержимого', en: 'This project has no content yet',
  es: 'El proyecto aún no tiene contenido', de: 'Dieses Projekt hat noch keine Inhalte',
  fr: 'Ce projet ne contient encore aucun contenu', pt_BR: 'Este projeto ainda não tem conteúdo',
}
// Keep only text and basic formatting; the opaque-origin sandbox is a second barrier
// against scripts, network access and access to the authenticated parent page.
function safeNoteHtml(content: string): string {
  const input = document.createElement('template'), output = document.createElement('template')
  input.innerHTML = content
  const allowed = new Set(['p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'])
  const discarded = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template'])
  function copy(node: Node, parent: Node): void {
    if (node.nodeType === Node.TEXT_NODE) { parent.appendChild(document.createTextNode(node.textContent ?? '')); return }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const tag = (node as Element).localName
    if (discarded.has(tag)) return
    const target = allowed.has(tag) ? document.createElement(tag) : parent
    if (target !== parent) parent.appendChild(target)
    for (const child of node.childNodes) copy(child, target)
  }
  for (const child of input.content.childNodes) copy(child, output.content)
  return output.innerHTML
}
function noteHtmlDocument(content: string): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"></head><body>${safeNoteHtml(content)}</body></html>`
}
const recoveryLabels: Record<SupportedLanguage, { open: string; heading: string; unavailable: string }> = {
  ru: { open: 'Открыть проект для чтения', heading: 'Заметки', unavailable: 'Не удалось безопасно проверить историю проекта. Она может содержать пока не поддерживаемые данные.' },
  en: { open: 'Open project for reading', heading: 'Notes', unavailable: 'The project history could not be verified safely. It may contain data that is not supported yet.' },
  es: { open: 'Abrir proyecto para leer', heading: 'Notas', unavailable: 'No se pudo verificar el historial del proyecto de forma segura. Puede contener datos aún no compatibles.' },
  de: { open: 'Projekt zum Lesen öffnen', heading: 'Notizen', unavailable: 'Der Projektverlauf konnte nicht sicher geprüft werden. Er kann noch nicht unterstützte Daten enthalten.' },
  fr: { open: 'Ouvrir le projet en lecture', heading: 'Notes', unavailable: 'L’historique du projet n’a pas pu être vérifié en toute sécurité. Il peut contenir des données non encore prises en charge.' },
  pt_BR: { open: 'Abrir projeto para leitura', heading: 'Notas', unavailable: 'Não foi possível verificar o histórico do projeto com segurança. Ele pode conter dados ainda não compatíveis.' },
}
const result = ref<BrowserCloudProjectRead | null>(null), busy = ref(false), error = ref<string | null>(null)
const stageLabels: Record<SupportedLanguage, { stages: string; project: string }> = {
  ru: { stages: 'Этапы', project: 'Проект' }, en: { stages: 'Stages', project: 'Project' },
  es: { stages: 'Etapas', project: 'Proyecto' }, de: { stages: 'Etappen', project: 'Projekt' },
  fr: { stages: 'Étapes', project: 'Projet' }, pt_BR: { stages: 'Etapas', project: 'Projeto' },
}
const documentUnavailable: Record<SupportedLanguage, string> = {
  ru: 'Этот тип истории документов пока недоступен в Web. История проекта не открыта.',
  en: 'This document history is not supported on Web yet. The project history was not opened.',
  es: 'Este historial de documentos aún no es compatible con Web. No se abrió el historial.',
  de: 'Dieser Dokumentverlauf wird im Web noch nicht unterstützt. Der Verlauf wurde nicht geöffnet.',
  fr: 'Cet historique de documents n’est pas encore pris en charge sur le Web. L’historique n’a pas été ouvert.',
  pt_BR: 'Este histórico de documentos ainda não é compatível com a Web. O histórico não foi aberto.',
}
const documentLabels: Record<SupportedLanguage, string> = {
  ru: 'Документы', en: 'Documents', es: 'Documentos', de: 'Dokumente', fr: 'Documents', pt_BR: 'Documentos',
}
const readOnlyLabels: Record<SupportedLanguage, string> = {
  ru: 'Проект доступен для чтения. Редактирование в Web пока недоступно.',
  en: 'You can read this project. Editing in Web is not yet available.',
  es: 'Puedes leer este proyecto. La edición en la Web aún no está disponible.',
  de: 'Du kannst dieses Projekt lesen. Die Bearbeitung im Web ist noch nicht verfügbar.',
  fr: 'Vous pouvez consulter ce projet. La modification sur le Web est encore indisponible.',
  pt_BR: 'Você pode ler este projeto. A edição na Web ainda não está disponível.',
}
// Only authenticated Tiptap text is presented. No source HTML, URLs or mark
// attributes enter the DOM; Vue escapes even literal markup inside text nodes.
function documentText(node: Record<string, unknown>): string {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : ''
  if (node.type === 'hardBreak') return '\n'
  const content = Array.isArray(node.content) ? node.content.map(child => documentText(child as Record<string, unknown>)).join('') : ''
  return content + (['paragraph', 'heading', 'codeBlock'].includes(String(node.type)) ? '\n' : '')
}
const unitLabels: Record<string, string> = {
  symbols: 'Символы', A4: 'Листы A4', author_list: 'Авторские листы', ficbook_pages: 'Страницы Ficbook',
}
const gameTab = ref(initialGameTab())
watch(gameTab, saveGameTab)
const missingGame = {
  ru: 'Чтобы открыть игру, опубликуйте игровой профиль из настольного приложения и обновите проект.',
  en: 'Publish your game profile from the desktop app and refresh the project to open the game.',
  es: 'Publica tu perfil de juego desde la aplicación de escritorio y actualiza el proyecto para abrir el juego.',
  de: 'Veröffentliche dein Spielprofil in der Desktop-App und aktualisiere das Projekt, um das Spiel zu öffnen.',
  fr: 'Publiez votre profil de jeu depuis l’application de bureau et actualisez le projet pour ouvrir le jeu.',
  pt_BR: 'Publique seu perfil de jogo no aplicativo de desktop e atualize o projeto para abrir o jogo.',
}
const fromHub = !props.projectOrigin && (props.section === 'notes' || props.section === 'maps')
const panel = ref(props.section ?? 'project')
const resource = computed(() => props.workspace && (panel.value === 'notes' || panel.value === 'maps'))
function navigate(section: NonNullable<typeof props.section>) {
  if (!props.section) panel.value = section
  emit('navigate', section)
}
watch(() => props.section, (section, previous) => {
  panel.value = section ?? 'project'
  dirty.value = false
  // NotesPage returns to the parent project after the route guard accepts navigation.
  if (panel.value === 'project' && (previous === 'notes' || previous === 'maps')) selectStage(null)
})
const showProject = computed(() => panel.value === 'project')
const showTexts = computed(() => !props.workspace || panel.value === 'texts')
const selectedDocument = ref<string | null>(null)
const stageDocuments = computed(() => recovery.value?.documents?.filter(document => document.stage_id === selectedStage.value) ?? [])
const selectedStageInfo = computed(() => recovery.value?.stages.find(stage => stage.id === selectedStage.value))
const textSymbols = computed(() => Object.fromEntries((recovery.value?.documents ?? []).map(doc =>
  [doc.stage_id ?? props.projectId, countTextSymbols(doc.content_json)])))
const selectedMap = computed(() => recovery.value?.maps?.find(map => map.project_id === props.projectId && map.stage_id === selectedStage.value))
const mapAnnotations = computed(() => Object.entries(selectedMap.value?.annotations ?? {}).map(([node, value]) => ({ node, ...(value as { title: string; tags: string[]; checklist: { id: string; text: string; checked: boolean }[] }) })))
const combinedMap = computed(() => {
  const project = snapshotDetail.value?.project
  if (!resource.value || selectedStage.value || !project?.combine_stage_mindmaps || !project.stages.length) return null
  return combineMaps((selectedMap.value?.data ?? blankMap.value) as JsonObject, project.stages, recovery.value?.maps ?? [])
})
const projectMap = computed<MindMapResponse | null>(() => {
  const value = selectedMap.value
  return (value || combinedMap.value || canEditMap.value) ? { project_id: props.projectId, stage_id: selectedStage.value, name: selectedStageInfo.value?.name ?? recovery.value!.project.name, data: (combinedMap.value?.data ?? value?.data ?? blankMap.value) as JsonObject,
    combined: !!combinedMap.value, read_only: !canEditMap.value, has_empty_completed_stage_map: !!combinedMap.value?.emptyCompleted } : null
})
const refuseMapWrite = async (): Promise<never> => { throw new Error('read_only') }
const activeDocument = computed(() => stageDocuments.value.find(document => document.id === selectedDocument.value))
const documentForReading = computed(() => activeDocument.value && cloudDocumentForReading(activeDocument.value))
const stageNotes = computed(() => recovery.value?.notes.filter(note => (resource.value && !selectedStage.value) || note.stage_id === selectedStage.value) ?? [])
const selectedStage = ref<string | null>(null)
// UI preference only: opaque account/project/Stage IDs, never text or keys.
function selectionKey(): string | null {
  const account = props.session.currentIdentity?.local_account_id
  return account ? `worta:recovery-stage:${JSON.stringify([account, props.projectId])}` : null
}
function rememberedStage(): string | null | undefined {
  try {
    const key = selectionKey(), raw = key && window.localStorage.getItem(key)
    if (!raw) return undefined
    const value: unknown = JSON.parse(raw)
    return value === null || typeof value === 'string' ? value : undefined
  } catch { return undefined } // Optional view preference; it grants no authority.
}
function rememberStage(): void {
  try { const key = selectionKey(); if (key) window.localStorage.setItem(key, JSON.stringify(selectedStage.value)) }
  catch { /* Reading remains available when optional browser preferences are blocked. */ }
}
const dirty = ref(false)
function canLeave() {
  return !publishing.value && (!dirty.value || window.confirm(t('Есть несохранённые изменения.')))
}
const projectBack = ref<HTMLButtonElement | null>(null)
const notesPage = ref<InstanceType<typeof NotesPage> | null>(null)
const manuscript = ref<InstanceType<typeof BrowserDocumentEditor> | null>(null)
async function beforeNavigation() {
  const editor = manuscript.value
  if (editor) return await editor.flush() && editor === manuscript.value && !dirty.value
  const notes = notesPage.value
  if (notes && (!await notes.savePendingMap() || notes !== notesPage.value)) return false
  return canLeave()
}
defineExpose({ canLeave, beforeNavigation, fromHub, selectedStage, selectedDocument, focusBack: () => projectBack.value?.focus() })
function warnUnsaved(event: BeforeUnloadEvent) {
  if (dirty.value) { event.preventDefault(); event.returnValue = true }
}
onMounted(() => window.addEventListener('beforeunload', warnUnsaved))
onBeforeUnmount(() => window.removeEventListener('beforeunload', warnUnsaved))
async function changeStage(id: string | null) {
  if (id === selectedStage.value) return
  // NotesPage already flushes the map before changing its scope filter.
  if (showProject.value && props.checkpoint ? await props.checkpoint() : canLeave()) {
    dirty.value = false
    selectStage(id)
    if (showProject.value) {
      await nextTick()
      projectBack.value?.focus({preventScroll:true})
      projectBack.value?.closest('.app-main')?.scrollTo({top:0, behavior:'instant'})
    }
  }
}
function selectStage(id: string | null): void {
  if (id !== selectedStage.value) selectedDocument.value = null
  selectedStage.value = id; rememberStage()
}
const recoveryError = ref(false)
const recovery = ref<Awaited<ReturnType<BrowserCloudAccountSession['readRecoveryProject']>> | null>(null)
const preferences = inject(webSettingsKey,null)
const gameEnabled = computed(() => preferences?.snapshot.value?.values.game_mode !== false)
const streakEnabled = computed(() => preferences?.snapshot.value?.values.global_streak !== false)
const planningDay = computed(() => preferences?.planningDay.value ?? todayIsoDate())
const snapshotDetail = computed(() => props.workspace && recovery.value
  ? projectDetail(recovery.value, !!result.value?.planHead && !result.value.nativeBootstrap, new Date(planningDay.value + "T12:00:00")) : null)
const detail = computed(() => showProject.value ? snapshotDetail.value : null)
const stageBack = computed(() => !!(detail.value && selectedStage.value && !error.value && !busy.value))
const sharedProject = computed(() => detail.value?.project.name === 'Общий проект')
const entity = computed(() => snapshotDetail.value?.project.stages.find(stage => stage.id === selectedStage.value) ?? snapshotDetail.value?.project)
const displayedStreak = computed(() => {
  const project = detail.value?.project
  if (!project || !streakEnabled.value || recovery.value?.accountGame?.global_streak.enabled === false) return null
  const owner = selectedStage.value && !project.deadline ? entity.value : project
  return owner?.deadline && owner.streak_enabled && owner.streak_status !== null ? owner : null
})
const editingStage = computed(() => snapshotDetail.value?.project.stages.find(stage => stage.id === stageDraft.value?.stageId))
const current = computed(() => recovery.value?.progress?.find(chain => chain.stage_id === selectedStage.value))
// The project page selects a progress owner independently of detail navigation and statistics.
const progressSelection = ref(props.initialProgressStage ?? '')
watch([detail, selectedStage], ([snapshot, stageId]) => {
  if (!snapshot) return
  progressSelection.value = progressStageId(snapshot.project.stages, stageId ?? progressSelection.value)
}, { immediate: true })
watch(progressSelection, id => {
  if (detail.value) emit('progressStage', id)
})
const progressStage = computed(() => selectedStage.value ?? (progressSelection.value || null))
const progressEntity = computed(() => progressStage.value === null ? snapshotDetail.value?.project
  : snapshotDetail.value?.project.stages.find(stage => stage.id === progressStage.value))
function recordedTotal(unit: import('@/types/api').UnitCode) {
  const fact = current.value?.entries.at(-1)
  return fact ? progressDisplay(progressMicros(fact.new_total), unit, fact.unit) : undefined
}
const progressChain = computed(() => recovery.value?.progress?.find(chain => chain.stage_id === progressStage.value))
const canWriteProgress = computed(() => !!progressEntity.value
  && !['завершен', 'в архиве'].includes(progressEntity.value.status)
  && !['завершен', 'в архиве'].includes(snapshotDetail.value?.project.status ?? '') && progressWritable.value
  && (!!progressChain.value || (!!result.value?.planHead && !result.value.nativeBootstrap)))
const nativeStageBalance = ref(false)
const balanceEditable = computed(() => (!!result.value?.planHead || nativeStageBalance.value) && progressWritable.value && (!editingStage.value
  || (!snapshotDetail.value?.unknown.includes(editingStage.value.id) && !editingStage.value.progress_entries.length)))
const projectWithCover = computed(() => snapshotDetail.value
  ? { ...snapshotDetail.value.project, cover_image: props.coverImage ?? null } : undefined)
const { sharingProgress, exportProgress } = useProgressExport(() => projectWithCover.value)
const statsId = ref('')
watch(selectedStage, () => { statsId.value = '' })
const statistics = computed(() => detail.value?.statistics(selectedStage.value ?? statsId.value))
function displayWebProject(read: BrowserCloudProjectRead) {
  result.value = read
  const { metadata, materials } = read
  if (!materials) return
  const stages = (read.structure?.stages ?? []).map(({header, stage}) => ({
    id: header.entity_id, editedAt: header.operation === 'update' ? header.updated_at : undefined,
    name: stage!.name, portable: stage!, settings: { ...stage!,
      unit: stage!.unit as import('@/platform/web/progressView').ProgressSettings['unit'] },
  }))
  const progress = (read.progress ?? []).filter(chain => chain.stage_id !== null || !stages.length).map(chain => {
    const settings = chain.stage_id === null ? metadata : stages.find(stage => stage.id === chain.stage_id)!.settings
    return presentProgress(chain, { ...settings, created_at: null } as ProgressSettings, planningDay.value)
  })
  recovery.value = { cursor: read.cursor, stages, notes: materials.notes, documents: materials.documents,
    maps: materials.maps, games: read.games ?? [], progress, accountGame: read.game?.state ?? null,
    project: { ...metadata, id: read.projectId, created_at: read.createdAt ?? null, updated_at: read.planHead?.header.updated_at ?? null, payload: {} } }
  if (!stages.some(stage => stage.id === selectedStage.value)) selectedStage.value = null
}
const emptyGame = shallowRef<EmptyCatalogRead | null>(null)
const gameSource = computed(() => emptyGame.value ?? result.value)
const accountGame = computed(() => emptyGame.value?.game?.state ?? recovery.value?.accountGame)
function displayGame(read: EmptyCatalogRead | BrowserCloudProjectRead) {
  if (read.projectId === null) {
    emptyGame.value = read
    emit('accountUpdated', read)
  } else {
    displayWebProject(read)
    emit('updated', read)
  }
}
const gameWritable = ref(false)
const gameWriteFailed = ref(false)
const lotteryDraws = ref<LotteryDraw[]>([])
const tokenWritable = ref(false)
const itemEffectWritable = ref(false)
const equipmentWritable = ref(false)
const consumablesWritable = ref(false)
const awardsWritable = ref(false)
const questsWritable = ref(false)
const creativeWritable = ref(false)
const dailyWritable = ref(false)
const specialtyWritable = ref(false)
const sessionsWritable = ref(false)
const weeklyWritable = ref(false)
const bankWritable = ref(false)
const surgeWritable = ref(false)
const skillsWritable = ref(false)
watch(() => gameWritable.value && panel.value === 'game' && !!gameSource.value?.game, async (ready, _, cleanup) => {
  awardsWritable.value = false
  questsWritable.value = false
  bankWritable.value = false
  weeklyWritable.value = false
  creativeWritable.value = false
  dailyWritable.value = false
  specialtyWritable.value = false
  sessionsWritable.value = false
  surgeWritable.value = false
  skillsWritable.value = false
  tokenWritable.value = false
  itemEffectWritable.value = false
  equipmentWritable.value = false
  consumablesWritable.value = false
  if (!ready || !props.session.gameActionWriteReady) return
  const probe = new AbortController()
  cleanup(() => probe.abort())
  const enabled = await props.session.gameActionWriteReady(probe.signal).catch(() => false)
  if (!probe.signal.aborted) skillsWritable.value = enabled
  if (probe.signal.aborted) return
  const usable = await props.session.gameActionWriteReady(probe.signal, 4).catch(() => false)
  if (!probe.signal.aborted) consumablesWritable.value = usable
  if (probe.signal.aborted) return
  const surge = await props.session.gameActionWriteReady(probe.signal, 6).catch(() => false)
  if (!probe.signal.aborted) surgeWritable.value = surge
  if (probe.signal.aborted) return
  const awards = await props.session.gameActionWriteReady(probe.signal, 7).catch(() => false)
  const quests = await props.session.gameActionWriteReady(probe.signal, 8).catch(() => false)
  const savings=gameSource.value?.game?.state.legacy?.savings
  const bank = await props.session.gameActionWriteReady(probe.signal, savings && !savings.closed ? 19 : 9).catch(() => false)
  if (!probe.signal.aborted) awardsWritable.value = awards
  if (!probe.signal.aborted) questsWritable.value = quests
  if (!probe.signal.aborted) bankWritable.value = bank
  if (probe.signal.aborted) return
  const weekly = await props.session.gameActionWriteReady(probe.signal, 10).catch(() => false)
  if (!probe.signal.aborted) weeklyWritable.value = weekly
  if (probe.signal.aborted) return
  const sessions = await props.session.gameActionWriteReady(probe.signal, 11).catch(() => false)
  if (probe.signal.aborted) return
  sessionsWritable.value = sessions
  const specialization = await props.session.gameActionWriteReady(probe.signal, 12).catch(() => false)
  if (probe.signal.aborted) return
  specialtyWritable.value = specialization
  const daily = await props.session.gameActionWriteReady(probe.signal, 13).catch(() => false)
  if (probe.signal.aborted) return
  dailyWritable.value = daily
  const creative = await props.session.gameActionWriteReady(probe.signal, 14).catch(() => false)
  if (probe.signal.aborted) return
  creativeWritable.value = creative
  const token = await props.session.gameActionWriteReady(probe.signal, 17).catch(() => false)
  if (!probe.signal.aborted) tokenWritable.value = token
  const effects = await props.session.gameActionWriteReady(probe.signal, 16).catch(() => false)
  if (!probe.signal.aborted) itemEffectWritable.value = effects
  const equipment = await props.session.gameActionWriteReady(probe.signal, 15).catch(() => false)
  if (!probe.signal.aborted) equipmentWritable.value = equipment
})
async function performGameAction(action: {skill: string} | 'creative_surge' | import('@/cloud/gameAwards').AwardAction | import('@/cloud/gameQuests').QuestAction | import('@/cloud/gameBank').BankRequest | {kind:'weekly';key:string} | import('@/cloud/gameCodec').SessionRequest | import('@/cloud/gameCodec').SpecialtyRequest | import('@/cloud/gameCodec').DailyRequest | import('@/cloud/gameCodec').CreativeRequest) {
  const ready = action === 'creative_surge' ? surgeWritable.value : 'skill' in action ? skillsWritable.value : action.kind==='creative' ? creativeWritable.value : action.kind==='daily' || action.kind==='challenge_focus' ? dailyWritable.value : action.kind==='specialization' ? specialtyWritable.value : action.kind.startsWith('session_') ? sessionsWritable.value : action.kind === 'weekly' ? weeklyWritable.value : action.kind === 'bank' ? bankWritable.value : action.kind === 'quest' ? questsWritable.value : awardsWritable.value
  if (!controller || gameWriteFailed.value || !ready || publishing.value || !gameSource.value?.game || editing.value) return
  const signal = controller.signal
  publishing.value = true
  try {
    const prior = gameSource.value.game.head.event_id
    const updated = await props.session.performGameAction(gameSource.value.projectId, gameSource.value.cursor, action, signal)
    if (signal.aborted || props.session.status !== 'unlocked') return
    displayGame(updated)
    if (updated.game?.head.event_id !== prior) {
      notifications.success(t('Изменения сохранены'))
      return true
    }
  } catch {
    // The response can be lost after the point has been spent. Require a
    // fresh authenticated game view before any further account action.
    if (!signal.aborted) gameWriteFailed.value = true
  } finally { publishing.value = false }
}
const syncControl = inject(webProjectSyncKey, null)
const paused = computed(() => syncControl?.enabled(props.projectId) === false)
const writable = computed(() => paused.value
  ? {stage:false, document:false, map:false, note:false} : materialGate.value)
const materialGate = ref({ stage: false, document: false, map: false, note: false })
const editing = ref<Extract<MaterialEdit, {kind: 'note'}> | null>(null)
const publishing = ref(false)
const failed = ref(false)
const documentConflict = shallowRef<BrowserCloudProjectRead | null>(null)
const editorGeneration = ref(0)
const remoteDocument = computed(() => documentConflict.value?.materials?.documents.find(doc => doc.stage_id === selectedStage.value))
function acceptDocumentHead(keepDraft: boolean) {
  const snapshot = documentConflict.value, remote = remoteDocument.value
  if (!snapshot || !remote || !controller || controller.signal.aborted || props.session.status !== 'unlocked'
    || publishing.value || snapshot.projectId !== props.projectId) return false
  documentConflict.value = null
  failed.value = false
  displayWebProject(snapshot)
  selectedDocument.value = remote.id
  if (!keepDraft) {
    dirty.value = false
    editorGeneration.value++
  }
  emit('updated', snapshot)
  return true
}
const noteConflict = ref<{ id: string; snapshot: BrowserCloudProjectRead } | null>(null)
function useNoteSnapshot(id: string) {
  const conflict = noteConflict.value
  if (!controller || !conflict || id !== conflict.id || controller.signal.aborted || props.session.status !== 'unlocked') return false
  noteConflict.value = null
  failed.value = false
  displayWebProject(conflict.snapshot)
  emit('updated', conflict.snapshot)
  return true
}
const duplicateName = ref(false)
const nativeMetadata = ref<BrowserCloudProjectRead | null>(null)
const planRead = computed(() => nativeMetadata.value ?? result.value)
const canEditPlan = computed(() => !!planRead.value?.nativeMetadataHead ||
  (!!planRead.value?.planHead && !planRead.value.nativeBootstrap))
async function refreshPlan(updated: BrowserCloudProjectRead) {
  if (updated.planHead) displayWebProject(updated)
  else await openRecovery()
  if (props.session.status === 'unlocked' && !disposed) emit('updated', updated)
}
const planDraft = ref<string | null>(null)
const planConflict = shallowRef<BrowserCloudProjectRead | null>(null)
watch(planDraft, () => { planConflict.value = null }, { flush: 'sync' })
function reconcilePlan() {
  const updated = planConflict.value
  if (!updated || props.session.status !== 'unlocked' || controller?.signal.aborted) return
  displayWebProject(updated)
  emit('updated', updated)
  editPlan()
}
let balanceEventId: string
function editPlan() {
  if (!canEditPlan.value || !materialGate.value.stage) return
  duplicateName.value = false
  balanceEventId = crypto.randomUUID()
  planDraft.value = crypto.randomUUID()
  failed.value = false
}
function eligibleForCompletion(item: typeof entity.value) {
  return !!item && !item.infinite && item.goal !== null && item.total >= item.goal
    && !detail.value?.unknown.includes(item.id)
    && detail.value?.project.status !== 'завершен' && item.status !== 'завершен'
}
const canComplete = computed(() => eligibleForCompletion(entity.value))
async function saveInventoryCategory(category: string) {
  if (!preferences) return
  try { await preferences.update({inventory_filter: category}) }
  catch { if (!disposed) notifications.error(t('Не удалось сохранить изменения.')) }
}
async function saveStageSort(value: StageSort) {
  if (!preferences || value === (preferences.snapshot.value?.values.frontend_stage_sort ?? 'manual')) return
  try { await preferences.update({frontend_stage_sort: value}) }
  catch { if (!disposed) notifications.error(t('Не удалось сохранить изменения.')) }
}
async function changeStatus(status: 'в архиве' | 'активен' | 'завершен', contextStageId?: string) {
  const read = planRead.value
  const stageId = contextStageId ?? selectedStage.value
  if (!controller || !read || !canEditPlan.value || publishing.value || progressSaving.value || !writable.value.stage) return
  if (status === 'завершен') {
    const item = contextStageId ? detail.value?.project.stages.find(stage => stage.id === contextStageId) : entity.value
    if (!eligibleForCompletion(item)) return
    if (!contextStageId && !window.confirm(t(
      'Завершить проект «{name}»? После этого он будет доступен только для просмотра.', {name: read.metadata.name},
    ))) return
  }
  const { signal } = controller
  publishing.value = true
  try {
    let updated
    if (stageId) {
      if (status !== 'завершен') return
      editWebStage(stageId)
      if (!stageDraft.value) return
      const edit = { ...stageDraft.value, complete: true }
      stageDraft.value = null
      updated = await props.session.saveWebStage(edit, signal)
    } else {
      updated = await props.session.changeProjectStatus(read, status, signal)
    }
    if (!signal.aborted && props.session.status === 'unlocked') {
      await refreshPlan(updated)
      if (!signal.aborted && !disposed) notifications.success(status === 'завершен'
        ? stageId ? t('Этап завершён.') : t('Проект завершён.')
        : status === 'в архиве' ? t('Проект перемещён в архив.') : t('Проект снова активен.'))
    }
  } catch {
    if (!signal.aborted) notifications.error(t('Не удалось сохранить изменения.'))
  } finally { publishing.value = false }
}
async function publishPlan(patch: ProjectUpdate, eventId = planDraft.value) {
  if (!eventId || !planRead.value || publishing.value || !controller) return
  const { signal } = controller
  const initial = planRead.value
  const prior = initial.metadata
  duplicateName.value = false
  publishing.value = true; failed.value = false
  try {
    const updated = await props.session.updateWebProject(props.projectId, planRead.value.cursor, eventId, patch.name ?? prior.name,
      { unit: (patch.unit ?? prior.unit) as import('@/platform/web/cloudProjectMetadataCreate').CloudProjectPlan['unit'],
        deadline: patch.deadline === undefined ? prior.deadline : patch.deadline,
        goal: patch.infinite ? null : patch.goal ?? prior.goal, personal_goal: patch.personal_goal ?? prior.personal_goal,
        work_method: patch.work_method === 'sync' ? undefined : patch.work_method, stages_enabled: patch.stages_enabled,
        streak_enabled: patch.streak_enabled, auto_freeze: patch.auto_freeze,
        combine_stage_mindmaps: patch.combine_stage_mindmaps ?? (patch.stages_enabled === false ? false : undefined) }, signal, undefined, patch.cover_image,
      patch.total === undefined ? undefined : { total: patch.total, eventId: balanceEventId })
    if (!signal.aborted && patch.cover_image && updated.metadata.cover_reference)
      emit('cover', props.projectId, updated.metadata.cover_reference.blob_id, patch.cover_image)
    if (signal.aborted || props.session.status !== 'unlocked') return
    await refreshPlan(updated)
    planDraft.value = null
  } catch (cause) {
    if (signal.aborted) return
    if (cause instanceof BrowserCloudReadError && cause.code === 'server_changed'
      && initial.planHead && !initial.nativeBootstrap && eventId === planDraft.value) {
      const current = await props.session.readCloudProject(props.projectId, signal, 'recovery').catch(() => null)
      if (signal.aborted || props.session.status !== 'unlocked' || eventId !== planDraft.value) return
      if (current?.planHead && current.materials && !current.nativeBootstrap && current.cursor > initial.cursor
        && current.planHead.epoch === initial.planHead.epoch
        && current.planHead.header.bootstrap_id === initial.planHead.header.bootstrap_id
        && current.metadata.status === prior.status && current.metadata.unit === prior.unit
        && current.metadata.stages_enabled === prior.stages_enabled
        && replaySame(current.metadata.cover_reference ?? null, prior.cover_reference ?? null)
        && replaySame(current.structure ?? null, initial.structure ?? null)
        && replaySame(current.progressHeads ?? [], initial.progressHeads ?? [])) {
        planConflict.value = current
        return
      }
    }
    duplicateName.value = cause instanceof BrowserCloudReadError && cause.code === 'duplicate_project_name'
    failed.value = !duplicateName.value
  } finally { publishing.value = false }
}
const stageDraft = ref<StageEdit | null>(null)
const stageConflict = shallowRef<BrowserCloudProjectRead | null>(null)
const remoteStage = computed(() => stageConflict.value?.structure?.stages.find(row =>
  row.header.entity_id === stageDraft.value?.stageId)?.stage)
watch(stageDraft, () => { stageConflict.value = null }, { flush: 'sync' })
function reconcileStage() {
  const snapshot = stageConflict.value, edit = stageDraft.value
  if (!snapshot || !edit || props.session.status !== 'unlocked' || controller?.signal.aborted) return
  displayWebProject(snapshot)
  emit('updated', snapshot)
  editWebStage(edit.create ? undefined : edit.stageId)
}
const duplicateStage = ref(false)
watch(stageDraft, () => { duplicateStage.value = false })
function editWebStage(id?: string) {
  if (!result.value?.planHead || !writable.value.stage) return
  const prior = result.value.structure?.stages.find(event => event.header.entity_id === id)?.stage
  if (id && !prior) return
  stageDraft.value = { create: !id, projectId: props.projectId, cursor: result.value.cursor,
    stageId: id ?? crypto.randomUUID(), eventId: crypto.randomUUID(), orderEventId: crypto.randomUUID(),
    updatedAt: canonicalizeSyncTimestamp(new Date().toISOString()), name: prior?.name ?? '',
    goal: prior?.goal ?? null, deadline: prior?.deadline ?? null, personalGoal: prior?.personal_goal ?? 0 }
  failed.value = false
}
function editStage(create: boolean, id = selectedStage.value) {
  const prior = recovery.value?.stages.find(stage => stage.id === id)
  if (!writable.value.stage || !recovery.value || !recovery.value.stages.length || !create && !prior) return
  stageDraft.value = { create, projectId: props.projectId, cursor: recovery.value.cursor,
    stageId: create ? crypto.randomUUID() : prior!.id, eventId: crypto.randomUUID(), orderEventId: crypto.randomUUID(),
    updatedAt: canonicalizeSyncTimestamp(new Date().toISOString()), name: create ? '' : prior!.name,
    deadline: create ? null : prior!.portable?.deadline ?? null,
    personalGoal: create ? 0 : prior!.portable?.personal_goal ?? 0,
    goal: create ? null : prior!.settings?.goal ?? null }
  failed.value = false
}
async function reorderStages(ids: string[]) {
  const read = result.value
  if (!controller || !read?.planHead || publishing.value || !writable.value.stage) return
  const { signal } = controller
  publishing.value = true
  failed.value = false
  try {
    const updated = await props.session.reorderWebStages(read.projectId, read.cursor, ids, signal)
    if (signal.aborted || props.session.status !== 'unlocked') return
    displayWebProject(updated)
    emit('updated', updated)
    notifications.success(t(sharedProject.value ? 'Порядок источников сохранён.' : 'Порядок этапов сохранён.'))
  } catch {
    if (!signal.aborted) failed.value = true
  } finally { publishing.value = false }
}

async function publishStage(payload: StageCreate | EntityUpdate) {
  if (!stageDraft.value || !controller || publishing.value || controller.signal.aborted) return
  const prior = editingStage.value
  const signal = controller.signal, edit: StageEdit = { ...stageDraft.value,
    balance: payload.total !== undefined && balanceEditable.value
      ? { total: payload.total, eventId: stageDraft.value.balance?.eventId ?? crypto.randomUUID() } : undefined,
    name: payload.name ?? stageDraft.value.name,
    goal: payload.infinite ? null : payload.goal ?? stageDraft.value.goal,
    deadline: payload.deadline === undefined ? stageDraft.value.deadline : payload.deadline,
    personalGoal: payload.personal_goal ?? stageDraft.value.personalGoal,
    options: {
      work_method: payload.work_method ?? prior?.work_method ?? 'manual',
      streak_enabled: payload.streak_enabled ?? prior?.streak_enabled ?? true,
      auto_freeze: payload.auto_freeze ?? prior?.auto_freeze ?? true,
    },
  }
  duplicateStage.value = edit.create && !!recovery.value?.stages.some(stage => stage.name === edit.name.trim())
  if (duplicateStage.value) return
  stageDraft.value.balance = edit.balance
  const saved = await saveStageEdit(edit, signal)
  if (saved && !signal.aborted && props.session.status === 'unlocked') {
    notifications.success(edit.create ? t(sharedProject.value ? 'Источник создан.' : 'Этап создан.')
      : t(sharedProject.value ? 'Источник сохранён.' : 'Этап сохранён.'))
  }
}
async function saveStageEdit(edit: StageEdit, signal: AbortSignal) {
  publishing.value = true; failed.value = false
  try {
    if (result.value?.planHead) {
      const updated = await props.session.saveWebStage(edit, signal)
      if (signal.aborted || props.session.status !== 'unlocked') return
      displayWebProject(updated)
      if (!props.workspace) selectStage(edit.stageId)
      emit('updated', updated)
      stageDraft.value = null
      return true
    }
    const updated = await props.session.saveStage(edit, signal)
    if (signal.aborted || props.session.status !== 'unlocked') return
    recovery.value = updated
    stageDraft.value = null
    if (!props.workspace) selectStage(edit.stageId)
    return true
  } catch (error) {
    const initial = result.value
    if (!signal.aborted && error instanceof BrowserCloudReadError && error.code === 'server_changed'
      && initial?.planHead && !initial.nativeBootstrap && stageDraft.value?.eventId === edit.eventId) {
      const current = await props.session.readCloudProject(props.projectId, signal, 'recovery').catch(() => null)
      if (signal.aborted || props.session.status !== 'unlocked' || stageDraft.value?.eventId !== edit.eventId) return
      const prior = initial.structure?.stages.find(row => row.header.entity_id === edit.stageId)
      const other = current?.structure?.stages.find(row => row.header.entity_id === edit.stageId)
      if (current?.planHead && current.materials && !current.nativeBootstrap && current.cursor > edit.cursor
        && replaySame(current.planHead, initial.planHead)
        && replaySame(current.structure?.order ?? null, initial.structure?.order ?? null)
        && replaySame(current.structure?.stages.filter(row => row.header.entity_id !== edit.stageId) ?? [],
          initial.structure?.stages.filter(row => row.header.entity_id !== edit.stageId) ?? [])
        && replaySame(current.progressHeads ?? [], initial.progressHeads ?? [])
        && (edit.create ? !other : prior?.stage && other?.stage && other.stage.status === prior.stage.status
          && other.stage.unit === prior.stage.unit && other.stage.created_at === prior.stage.created_at
          && other.header.event_id !== edit.eventId)) {
        stageConflict.value = current
        return
      }
    }
    if (!signal.aborted) failed.value = true
  } finally { publishing.value = false }
}
const phone = useLayoutQuery(phoneLayout)

async function openResource(resource: 'texts' | 'notes' | 'maps', stage?: string) {
  if (stage) {
    await changeStage(stage)
    if (disposed || selectedStage.value !== stage || entity.value?.id !== stage) return
  }
  if (resource === 'texts') await openTextEditor()
  else navigate(resource)
}

async function openTextEditor() {
  const owner = entity.value
  const stageId = selectedStage.value
  if (!controller || publishing.value || !owner || !recovery.value || owner.work_method === 'sync') return
  if (owner.work_method === 'manual') {
    if (!writable.value.stage || !writable.value.document || (!stageId && !canEditPlan.value)) {
      failed.value = true
      return
    }
    if (!window.confirm(t('Встроенный редактор будет добавлять записи только из текста документа. Ручной ввод и синхронизация станут недоступны до следующей смены метода. Переключить метод и открыть текст?'))) return
    if (stageId) {
      await saveStageEdit({ create: false, projectId: props.projectId, stageId, cursor: recovery.value.cursor,
        eventId: crypto.randomUUID(), orderEventId: crypto.randomUUID(),
        updatedAt: canonicalizeSyncTimestamp(new Date().toISOString()), name: owner.name,
        goal: owner.goal, deadline: owner.deadline, personalGoal: owner.personal_goal,
        options: { work_method: 'app', streak_enabled: owner.streak_enabled, auto_freeze: owner.auto_freeze },
      }, controller.signal)
    } else await publishPlan({ work_method: 'app' }, crypto.randomUUID())
    if (disposed || failed.value || selectedStage.value !== stageId || panel.value !== 'project'
      || entity.value?.work_method !== 'app' || props.session.status !== 'unlocked') return
  }
  navigate('texts')
}
const needsDocumentStage = computed(() => !!result.value?.planHead && !result.value.nativeBootstrap
  && !!recovery.value?.stages.length && selectedStage.value === null && !stageDocuments.value.length)
const canEditMap = computed(() => !!resource.value && !completed.value && writable.value.map && !!recovery.value)
const blankMap = computed(() => ({ nodeData: { id: crypto.randomUUID(),
  topic: selectedStageInfo.value?.name ?? recovery.value?.project.name ?? '', children: [] } }))
const mapChoice = ref<InstanceType<typeof MapRevisionChoice> | null>(null)
const mapConflict = shallowRef<BrowserCloudProjectRead | null>(null)
const remoteMaps = computed(() => (mapConflict.value?.materials?.maps ?? []).filter(map =>
  !recovery.value?.maps.some(row => row.event_id === map.event_id)))
async function chooseMap(local: boolean) {
  const snapshot = mapConflict.value, event = mapEventId.value
  if (!snapshot || !event || !controller || controller.signal.aborted || publishing.value
    || snapshot.projectId !== props.projectId || props.session.status !== 'unlocked') return
  if (!local && !notesPage.value?.discardCloudMap()) return
  mapConflict.value = null
  failed.value = false
  if (local) {
    event.approved = snapshot
    event.attempts.clear()
    await notesPage.value?.savePendingMap()
  } else {
    dirty.value = false
    displayWebProject(snapshot)
    emit('updated', snapshot)
  }
}
const mapEventId = computed(() => {
  if (!recovery.value || !canEditMap.value) return null
  // Retain the whole batch identity until this snapshot or owner changes.
  // A retry after a lost response must verify every committed event.
  return { approved: undefined as BrowserCloudProjectRead | undefined, cursor: recovery.value.cursor, stageId: selectedStage.value, attempts: new Map<string | null, { eventId: string; createdAt: string }>() }
})
const inlineDocument = computed<Extract<MaterialEdit, {kind: 'document'}> | null>(() => {
  if (!props.workspace || !showTexts.value || needsDocumentStage.value || !writable.value.document || !recovery.value) return null
  const doc = stageDocuments.value[0]
  return { kind: 'document', projectId: props.projectId, stageId: selectedStage.value,
    cursor: recovery.value.cursor, eventId: crypto.randomUUID(), title: doc?.title ?? t('Текст'),
    content: doc ? cloudDocumentForReading(doc, true) : { type: 'doc', content: [{ type: 'paragraph' }] } }
})
async function persistMap(data: JsonObject, scope: { projectId: string; stageId?: string | null } = { projectId: props.projectId, stageId: selectedStage.value }, _heads?: JsonObject, baseline?: JsonObject) {
  if (mapConflict.value || !mapEventId.value || !recovery.value || props.projectId !== scope.projectId || scope.stageId !== selectedStage.value)
    return refuseMapWrite()
  const map = projectMap.value!
  const event = mapEventId.value
  const payload = cloudMapForSave(data, map.data)
  const changes = combinedMap.value ? combinedMap.value.changes(payload, baseline && cloudMapForSave(baseline, map.data))
    : [{ stageId: event.stageId, data: payload }]
  if (!changes.length) return { ...map, data }
  const maps = recovery.value.maps
  const edits: Extract<MaterialEdit, {kind: 'map'}>[] = []
  for (const change of changes) {
    const owner = maps.find(item => item.stage_id === change.stageId)
    const attempt = event.attempts.get(change.stageId) ?? { eventId: crypto.randomUUID(), createdAt: new Date().toISOString() }
    event.attempts.set(change.stageId, attempt)
    const annotations = await mapAnnotationsForSave(change.data, owner?.annotations, attempt.createdAt)
    if (event !== mapEventId.value) return refuseMapWrite()
    edits.push({ kind: 'map', projectId: props.projectId, cursor: event.approved?.cursor ?? event.cursor, eventId: attempt.eventId, ...change, annotations })
  }
  const saved = await publish(edits[0]!, edits.slice(1), false, event.approved, true)
  if (!saved) throw new Error(t('Не удалось сохранить изменения.'))
  return { ...map, data }
}
async function tradeItem(index: number, trade: 'buy' | 'sell' | 'use' | 'start', quantity = 1) {
  if (trade === 'use' && !consumablesWritable.value && !equipmentWritable.value && !itemEffectWritable.value && !tokenWritable.value) return
  if (!controller || publishing.value || gameWriteFailed.value || !gameSource.value || (trade === 'start') === !!gameSource.value.game || editing.value) return
  const signal = controller.signal
  publishing.value = true
  try {
    const previous = gameSource.value.game?.state.item_effects?.draws.length ?? 0
    const updated = await props.session.tradeGame(gameSource.value.projectId, gameSource.value.cursor, index, trade, signal, quantity)
    if (signal.aborted || props.session.status !== 'unlocked') return
    if (trade === 'use') lotteryDraws.value = updated.game?.state.item_effects?.draws.slice(previous) ?? []
    displayGame(updated)
    return true
  } catch {
    if (!signal.aborted) gameWriteFailed.value = true
  } finally { publishing.value = false }
}
type CardEdit = Extract<MaterialEdit, {kind: 'map' | 'note'}>
async function publish(edit: MaterialEdit, extra: CardEdit[] = [], fromEditor = false, approved?: BrowserCloudProjectRead, fromMap = false) {
  if (!controller || controller.signal.aborted || publishing.value || (edit.kind !== 'map' && (editing.value ?? inlineDocument.value)?.eventId !== edit.eventId)) return
  const signal = controller.signal
  publishing.value = true
  failed.value = false
  try {
    if (result.value?.planHead) {
      const updated = await props.session.saveWebMaterial(edit, signal, extra, approved ?? result.value)
      if (signal.aborted || props.session.status !== 'unlocked') return
      displayWebProject(updated)
      emit('updated', updated)
      if (edit.kind === 'document') selectedDocument.value = updated.materials?.documents.find(doc => doc.stage_id === edit.stageId)?.id ?? null
      editing.value = null
      return true
    }
    if (extra.length && !fromMap) { failed.value = true; return false }
    const updated = extra.length ? await props.session.saveMaterial(edit, signal, extra)
      : await props.session.saveMaterial(edit, signal)
    if (signal.aborted || props.session.status !== 'unlocked') return
    recovery.value = updated
    if (edit.kind === 'document') selectedDocument.value = updated.documents.find(doc => doc.stage_id === edit.stageId)?.id ?? null
    editing.value = null
    return true
  } catch (cause) {
    if (!signal.aborted) {
      if (fromMap && cause instanceof MaterialRevisionConflict && edit.kind === 'map') {
        mapConflict.value = cause.snapshot
        await nextTick()
        mapChoice.value?.focus()
      }
      if (cause instanceof MaterialRevisionConflict && edit.kind === 'document' && inlineDocument.value?.eventId === edit.eventId)
        documentConflict.value = cause.snapshot
      if (fromEditor && cause instanceof MaterialRevisionConflict && edit.kind === 'note' && !extra.length)
        noteConflict.value = { id: edit.noteId, snapshot: cause.snapshot }
      failed.value = true
    }
  } finally { publishing.value = false }
}
const completed = computed(() => snapshotDetail.value?.project.status === 'завершен'
  || snapshotDetail.value?.project.stages.some(stage => stage.id === selectedStage.value && stage.status === 'завершен') === true)
const notesReadOnly = computed(() => completed.value || !writable.value.note)
const cards = computed(() => [
  ...stageNotes.value.map(cloudNoteCard),
  ...(recovery.value?.maps ?? []).filter(map => !selectedStage.value || map.stage_id === selectedStage.value).flatMap(mapCards),
].map(note => {
  const stage = snapshotDetail.value?.project.stages.find(item => item.id === note.stage_id)
  return { ...note, color: note.color || 'default', stage_name: stage?.name ?? null,
    content: note.content_format === 'html' ? safeNoteHtml(note.content) : note.content,
    read_only: stage?.status === 'завершен' || (note.source_type === 'mindmap' ? completed.value || !writable.value.map : notesReadOnly.value) }
}).sort((a, b) => Number(a.archived) - Number(b.archived) || Number(b.pinned) - Number(a.pinned) || a.sort_order - b.sort_order
  || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0)))

function nextNoteOrder() {
  // Desktop allocates across the whole project, including other stages and map notes.
  const view = recovery.value
  if (!view) return 0
  let last = -1
  for (const note of view.notes) last = Math.max(last, note.sort_order)
  for (const map of view.maps) {
    for (const note of mapCards(map)) last = Math.max(last, note.sort_order)
  }
  return last + 1
}

function prepareNote(id: string, patch: ProjectNotePatch, options: { create?: boolean; remove?: boolean; order?: number } = {}, pending?: Extract<CardEdit, {kind: 'map'}>): CardEdit | false {
  const note = cards.value.find(item => item.id === id)
  if (note?.source_type === 'mindmap') {
    const owner = recovery.value?.maps.find(item => item.stage_id === note.stage_id)
    if (!owner || !recovery.value || !note.source_node_id || note.read_only || progressSaving.value || editing.value) return false
    return { kind: 'map', projectId: props.projectId, stageId: owner.stage_id,
      cursor: recovery.value.cursor, eventId: crypto.randomUUID(), ...patchMapNote(pending ? { ...owner, data: pending.data, annotations: pending.annotations ?? owner.annotations } : owner, note.source_node_id, patch, options) }
  }
  if (notesReadOnly.value || !recovery.value || editing.value || progressSaving.value
    || note?.read_only || (!note && !options.create)) return false
  const edit: Extract<MaterialEdit, {kind: 'note'}> = {
    kind: 'note', projectId: props.projectId, stageId: note ? note.stage_id : selectedStage.value,
    cursor: recovery.value.cursor, eventId: crypto.randomUUID(), create: !!options.create, remove: options.remove,
    tags: [...(patch.tags ?? note?.tags ?? [])], pinned: patch.pinned ?? note?.pinned ?? false,
    checklist: (patch.checklist ?? note?.checklist ?? []).map(item => ({ ...item })), color: patch.color ?? note?.color ?? 'default',
    archived: patch.archived ?? note?.archived ?? false, sortOrder: options.order ?? note?.sort_order ?? nextNoteOrder(),
    noteId: id, title: patch.title ?? note?.title ?? '',
    content: patch.content ?? recovery.value.notes.find(item => item.id === id)?.content ?? '',
  }
  return edit
}
// A successful server commit can outlive its HTTP response. Keep only the
// identifiers for the same intent in this reader until verified readback.
let lastNote: { key: string; id: string; eventId: string } | undefined
async function writeNote(id: string | null, patch: ProjectNotePatch, options: { remove?: boolean } = {}) {
  if (publishing.value || !recovery.value) return
  const key = JSON.stringify([recovery.value.cursor, selectedStage.value, id, patch, options])
  const prior = lastNote?.key === key ? lastNote : undefined
  const noteId = id ?? prior?.id ?? crypto.randomUUID()
  const edit = prepareNote(noteId, patch, { ...options, create: id === null })
  if (!edit) return
  if (prior) edit.eventId = prior.eventId
  lastNote = { key, id: noteId, eventId: edit.eventId }
  if (edit.kind === 'note') editing.value = edit
  try {
    if (!await publish(edit, [], patch.content !== undefined)) return
    lastNote = undefined
    return noteId
  } finally {
    if (edit.kind === 'note') editing.value = null
  }
}
// A lost response can be confirmed on retry by the same event IDs and cursor.
let lastOrder: { key: string; events: string[] } | null = null
const cloudNotes = {
  projectId: props.projectId, stageId: selectedStage, fromHub, get map() { return panel.value === 'maps' },
  name: computed(() => selectedStageInfo.value?.name ?? recovery.value?.project.name ?? ''),
  selectStage: changeStage, changed(value: boolean) { dirty.value = value },
  back() { if (fromHub) emit('back'); else navigate('project') },
  notes: cards, mindMap: projectMap, loading: busy, mutating: publishing, readOnly: notesReadOnly,
  unavailable: computed(() => !writable.value.note),
  context: computed(() => ({ hasStages: !!recovery.value?.stages.length, stages: recovery.value?.stages ?? [] })),
  error: computed(() => failed.value ? t('Не удалось сохранить изменения.') : null),
  // The reader owns loading, cancellation and verified re-reads after publication.
  async load() {}, invalidate() {}, async refreshMindMap() { return projectMap.value },
  saveMindMap: persistMap, importXMind: refuseMapWrite,
  async createNote() {
    const id = await writeNote(null, {})
    return id ? cards.value.find(note => note.id === id) ?? null : null
  },
  remoteNote: computed(() => {
    const conflict = noteConflict.value
    const note = conflict?.snapshot.materials?.notes.find(row => row.id === conflict.id)
    if (!note) return null
    const card = cloudNoteCard(note)
    if (card.content_format === 'html') {
      const template = document.createElement('template')
      template.innerHTML = safeNoteHtml(card.content)
      card.content = template.content.textContent ?? ''
    }
    return card
  }),
  useNoteSnapshot,
  clearConflict() { if (noteConflict.value) { noteConflict.value = null; failed.value = false } },
  async updateNote(id: string, patch: ProjectNotePatch) {
    return await writeNote(id, patch) ? cards.value.find(note => note.id === id) ?? null : null
  },
  deleteNote: async (id: string) => !!await writeNote(id, {}, { remove: true }),
  async reorderNotes(ids: string[]) {
    const edits = new Map<string, CardEdit>()
    for (const [order, id] of ids.entries()) {
      const note = cards.value.find(item => item.id === id)
      if (!note || note.read_only) { failed.value = true; return false }
      if (note.sort_order === order) continue
      const key = note.source_type === 'mindmap' ? 'map:' + note.stage_id : 'note:' + id
      const pending = edits.get(key)
      const edit = prepareNote(id, {}, { order }, pending?.kind === 'map' ? pending : undefined)
      if (!edit) { failed.value = true; return false }
      edits.set(key, edit)
    }
    const batch = [...edits.values()]
    const key = JSON.stringify([props.projectId, selectedStage.value, recovery.value?.cursor, ids])
    if (lastOrder?.key === key) {
      const events = lastOrder.events
      batch.forEach((edit, index) => { edit.eventId = events[index] ?? edit.eventId })
    }
    lastOrder = { key, events: batch.map(edit => edit.eventId) }
    const [first, ...extra] = batch
    if (!first) return true
    if (first.kind === 'note') editing.value = first
    try {
      const saved = !!await publish(first, extra)
      if (saved) lastOrder = null
      return saved
    } finally { editing.value = null }
  },
}
const progressGate = ref(false)
const progressWritable = computed(() => !paused.value && progressGate.value)
const progressSaving = ref(false)
const progressSaveFailed = ref(false)
const progressSaved = ref(false)
const progressFeedback = ref<string | null>(null)
const removingProgress = ref(false)
function reportProgressRemoval() {
  progressFeedback.value = t('Запись прогресса удалена, итог пересчитан.')
  notifications.success(progressFeedback.value)
}
watch([selectedStage, progressSelection, panel], () => { progressSaved.value = false; progressFeedback.value = null; progressSaveFailed.value = false })
let controller: AbortController | null = null
let disposed = false
const unsubscribe = props.session.onRevoked(() => {
  emptyGame.value = null
  mapConflict.value = null
  documentConflict.value = null
  noteConflict.value = null
  planDraft.value = null; stageDraft.value = null; editing.value = null; controller?.abort(); result.value = null; recovery.value = null; selectedDocument.value = null; error.value = null; recoveryError.value = false
  emit('invalidated')
})
async function open(): Promise<void> {
  if (disposed) return
  controller?.abort()
  const active = new AbortController(); controller = active
  result.value = null; recovery.value = null; selectedDocument.value = null; error.value = null; recoveryError.value = false; busy.value = true
  try {
    const value = await props.session.readCloudProject(props.projectId, active.signal)
    if (!active.signal.aborted && props.session.status === 'unlocked') result.value = value
  } catch (cause) {
    if (active.signal.aborted) return
    if (props.session.status !== 'unlocked') { emit('invalidated'); return }
    error.value = cause instanceof BrowserCloudReadError || cause instanceof BrowserPersistenceError ? cause.code : 'connection_failed'
  } finally { if (controller === active) busy.value = false }
}
async function settleWritingDay(read: BrowserCloudProjectRead | EmptyCatalogRead, signal: AbortSignal) {
  const streak = read.game?.state.global_streak
  if (signal.aborted || !gameEnabled.value || !streakEnabled.value || !gameWritable.value || !(showProject.value || props.gameOnly)
    || (read.projectId !== null && !read.planHead) || !streak || !streakLossAfter(streak, planningDay.value)) return
  const updated = await props.session.refreshGameDay(read.projectId, read.cursor, signal)
  if (signal.aborted || props.session.status !== 'unlocked') return
  displayGame(updated)
  window.dispatchEvent(new Event('worta-notifications'))
}

const pendingDayChange = ref(false)
watch(planningDay, () => { pendingDayChange.value = true })
watch(() => pendingDayChange.value && !busy.value && !publishing.value && !progressSaving.value
  && !dirty.value && !planDraft.value && !stageDraft.value && !editing.value && !inlineDocument.value
  && (showProject.value || props.gameOnly) && gameWritable.value, async ready => {
  if (!ready || !controller || !gameSource.value) return
  pendingDayChange.value = false
  const { signal } = controller
  publishing.value = true
  try {
    await settleWritingDay(gameSource.value, signal)
  } catch (cause) {
    if (!signal.aborted) reportRecoveryFailure(cause)
  } finally {
    publishing.value = false
  }
})

function reportRecoveryFailure(cause: unknown) {
  // A lost response can leave the local game and progress cursors behind the server.
  gameWritable.value = false
  progressGate.value = false
  if (props.session.status !== 'unlocked') { emit('invalidated'); return }
  error.value = cause instanceof BrowserCloudReadError || cause instanceof BrowserPersistenceError || cause instanceof BrowserReplayError ? cause.code : 'unsafe_history'
}

async function openRecovery(): Promise<void> {
  if (disposed) return
  mapConflict.value = null
  documentConflict.value = null
  noteConflict.value = null
  emptyGame.value = null
  const priorDocument = selectedDocument.value ?? props.initialDocument ?? null, priorSelection = selectedStage.value, hadRecovery = recovery.value !== null
  controller?.abort(); const active = new AbortController(); controller = active
  result.value = null; recovery.value = null; selectedDocument.value = null; error.value = null; recoveryError.value = true; busy.value = true
  planDraft.value = null; stageDraft.value = null; editing.value = null; materialGate.value = { stage: false, document: false, map: false, note: false }
  gameWritable.value = false
  awardsWritable.value = false
  questsWritable.value = false
  bankWritable.value = false
  surgeWritable.value = false
  skillsWritable.value = false
  lotteryDraws.value = []
  tokenWritable.value = false
  itemEffectWritable.value = false
  equipmentWritable.value = false
  consumablesWritable.value = false
  gameWriteFailed.value = false
  nativeMetadata.value = null
  nativeStageBalance.value = false; progressSaved.value = false; progressFeedback.value = null
  progressGate.value = false; progressSaveFailed.value = false
  try {
    if (props.workspace && props.gameOnly && !props.projectId) {
      // Only a verified empty registry can supply the account's epoch without a project.
      const read = await props.session.readEmptyCatalog(active.signal)
      await props.session.materialCapabilities(active.signal)
      const ready = await props.session.gameWriteReady(active.signal).catch(() => false)
      if (!active.signal.aborted && props.session.status === 'unlocked') {
        displayGame(read)
        gameWritable.value = ready
        await settleWritingDay(read, active.signal)
      }
      return
    }
    const opened = props.workspace
      ? await readCloudWorkspaceProject(props.session, props.projectId, active.signal)
      : { kind: 'project' as const, project: await props.session.readRecoveryProject(props.projectId, active.signal), stageBalance: false }
    if (opened.kind === 'webProject') {
      if (!active.signal.aborted && props.session.status === 'unlocked') {
        displayWebProject(opened.metadata)
        emit('updated', opened.metadata)
        const requested = opened.metadata.materials?.documents.find(doc => doc.id === (hadRecovery ? priorDocument : props.initialDocument))
        if (!hadRecovery && props.initialDocument && !requested) throw new Error('document_unavailable')
        if (!hadRecovery && props.initialStage && opened.metadata.structure?.stages.some(row => row.header.entity_id === props.initialStage))
          selectStage(props.initialStage)
        if (requested) {
          selectStage(requested.stage_id)
          selectedDocument.value = requested.id
        }
        if (opened.metadata.planHead) {
          const gate = await props.session.materialCapabilities(active.signal).catch(() => null)
          const progressReady = await props.session.progressWriteReady?.(active.signal).catch(() => false)
          if (!active.signal.aborted) progressGate.value = !!progressReady
          if (gate && !active.signal.aborted) materialGate.value = gate
          if (!active.signal.aborted && props.session.gameWriteReady) {
            const ready = await props.session.gameWriteReady(active.signal).catch(() => false)
            if (!active.signal.aborted && props.session.status === 'unlocked') gameWritable.value = ready
            await settleWritingDay(opened.metadata, active.signal)
          }
        }
      }
      return
    }
    const value = opened.project
    if (!active.signal.aborted && props.session.status === 'unlocked') {
      recovery.value = value
      nativeMetadata.value = 'nativeMetadata' in opened ? opened.nativeMetadata ?? null : null
      nativeStageBalance.value = opened.stageBalance === true
      const requested = value.documents?.find(document => document.id === priorDocument)
      if (!hadRecovery && props.initialDocument && !requested) throw new Error('document_unavailable')
      const remembered = hadRecovery ? priorSelection : requested ? requested.stage_id : props.workspace && (showProject.value || resource.value) ? props.initialStage ?? null : rememberedStage()
      selectedStage.value = remembered === null || value.stages.some(stage => stage.id === remembered)
        ? remembered! : props.workspace ? null : value.games?.some(game=>game.event.header.stage_id===null) || value.progress?.some(progress => progress.stage_id === null) || value.notes.some(note => note.stage_id === null) || value.documents?.some(document => document.stage_id === null) || value.maps?.some(map => map.project_id === props.projectId && map.stage_id === null) ? null : value.stages[0]?.id ?? null
      selectedDocument.value = value.documents?.some(document => document.id === priorDocument && document.stage_id === selectedStage.value) ? priorDocument : null
      rememberStage()
      if (props.workspace && props.session.materialCapabilities && Number.isSafeInteger(value.cursor)) {
        const gate = await props.session.materialCapabilities(active.signal).catch(() => null)
        if (gate && !active.signal.aborted && props.session.status === 'unlocked') materialGate.value = gate
      }
      if (props.workspace && (value.progress?.length || nativeStageBalance.value)) {
        const ready = await props.session.progressWriteReady(active.signal).catch(() => false)
        if (!active.signal.aborted && props.session.status === 'unlocked') progressGate.value = ready
      }
    }
  } catch (cause) {
    if (active.signal.aborted) return
    reportRecoveryFailure(cause)
  } finally { if (controller === active) busy.value = false }
}
async function saveProgress(progress: BrowserProgressView | undefined, action: ProgressAction) {
  if (!controller || controller.signal.aborted || publishing.value || progressSaving.value || !progressWritable.value) return
  const signal = controller.signal
  removingProgress.value = 'remove' in action
  progressSaving.value = true; progressSaveFailed.value = false; progressSaved.value = false; progressFeedback.value = null
  try {
    if (result.value?.planHead) {
      const previous = result.value.game?.head.event_id
      const stageId = progress ? progress.stage_id : progressStage.value
      const updated = await props.session.saveWebProgress(props.projectId, stageId, result.value.cursor, progress?.event_id ?? null, action, signal)
      if (!signal.aborted && props.session.status === 'unlocked') {
        displayWebProject(updated)
        progressSaved.value = 'total' in action
        const entry = recovery.value?.progress?.find(chain => chain.stage_id === stageId)?.entries.at(-1)
        const owner = stageId === null ? snapshotDetail.value?.project
          : snapshotDetail.value?.project.stages.find(stage => stage.id === stageId)
        if ('remove' in action) reportProgressRemoval()
        else if (entry && owner) {
          const notice = progressChangeNotification({ entry }, owner, t, locale.formatNumber, locale.formatUnit)
          if (notice) {
            progressFeedback.value = notice.message
            notifications.show(notice.message, notice.kind)
          }
          const head = updated.game?.head
          if (head && previous && head.event_id !== previous) {
            for (const id of [...head.parents, head.event_id]) {
              const reward = updated.notifications?.find(n => n.id === id && id !== previous && n.reward)
              if (reward) notifications.success(gameHistoryMessage(reward, t, locale.formatNumber))
            }
          }
        }
        emit('updated', updated)
      }
      return
    }
    if (!progress) return
    const updated = await props.session.saveProgress(props.projectId, progress.stage_id, progress.event_id, action, signal)
    if (!signal.aborted) {
      recovery.value = updated
      if ('remove' in action) reportProgressRemoval()
      progressSaved.value = 'total' in action
    }
  } catch {
    if (!signal.aborted) {
      progressSaveFailed.value = true
      notifications.error(t('Не удалось сохранить изменения.'))
    }
  } finally { progressSaving.value = false }
}
onMounted(async () => {
  if (!props.autoOpenRecovery) return open()
  const requested = props.initialEditCursor
  await openRecovery()
  if (requested === undefined || controller?.signal.aborted || props.session.status !== 'unlocked') return
  const read = planRead.value
  if (!read || !canEditPlan.value || !materialGate.value.stage || requested !== read.cursor
    || read.metadata.status === 'завершен' || read.metadata.name === 'Общий проект') {
    failed.value = true
    return
  }
  editPlan()
})
watch(() => props.projectId, () => { if (props.autoOpenRecovery) void openRecovery() })
onBeforeUnmount(() => { disposed = true; unsubscribe(); controller?.abort(); result.value = null; recovery.value = null; selectedDocument.value = null })
</script>

<template>
  <section data-testid="cloud-project-read" :data-project-id="projectId"
    :class="{ 'detail-workspace': workspace && showProject && !gameOnly }">
    <button v-if="workspace && showProject && !gameOnly" ref="projectBack" type="button" class="back-link"
      :data-testid="stageBack ? 'cloud-project-notes-select' : 'cloud-project-back'"
      @click="stageBack ? changeStage(null) : emit('back')">
      <IonIcon :icon="arrowBackOutline" aria-hidden="true" />
      {{ stageBack ? t('Вернуться к проекту') : t('Все проекты') }}
    </button>
    <template v-if="!workspace">
      <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="open">{{ busy ? t('Загружаем с сервера…') : words.open }}</button>
      <button data-testid="cloud-notes-open" class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="openRecovery">{{ recoveryLabels[locale.language].open }}</button>
    </template>
    <p v-if="paused && !gameOnly" role="status">{{ t('Синхронизация приостановлена. Проект доступен только для чтения.') }}</p>
    <StatePanel v-if="workspace && busy" :title="t('Загружаем с сервера…')" loading />
    <div v-if="workspace && !busy && !error && !recovery && !emptyGame && (!result || !showProject)" role="status">
      <p>{{ result ? words.partial : t('Нет данных') }}</p>
      <button class="nf-button nf-button--secondary" type="button" @click="openRecovery">{{ t('Повторить загрузку') }}</button>
    </div>
    <p v-if="error" role="alert" :data-read-code="error">{{ error === 'connection_failed' ? words.network : error === 'document_recovery_unavailable' ? documentUnavailable[locale.language] : recoveryError ? recoveryLabels[locale.language].unavailable : `${words.blocked}: ${error}` }}</p>
    <button v-if="workspace && error" class="nf-button nf-button--secondary" type="button" @click="openRecovery">{{ t('Повторить загрузку') }}</button>
    <ProjectEditDialog v-if="projectWithCover" :open="!!planDraft" cloud-plan :global-streak-enabled="streakEnabled && (recovery?.accountGame?.global_streak.enabled ?? true)"
      :project="projectWithCover" :game-mode-enabled="gameEnabled && !!preferences?.snapshot.value" :submitting="publishing"
      :recorded-total="recordedTotal" :balance-editable="!planRead?.nativeMetadataHead && progressWritable && !current?.entries.length"
      :api-error="duplicateName ? t('Проект с таким именем уже существует.') : planDraft && failed ? t('Не удалось сохранить изменения.') : null"
      :server-conflict="!!planConflict" @reconcile="reconcilePlan"
      @close="planDraft = null" @submit="publishPlan">
      <template #server-version>
        <details v-if="planConflict">
          <summary>{{ t('Проверенная облачная версия') }}</summary>
          <ProjectMetadataSummary :metadata="planConflict.metadata" />
        </details>
      </template>
    </ProjectEditDialog>
    <StageDialog v-if="snapshotDetail" cloud :balance-editable="balanceEditable" :open="!!stageDraft"
      :project-unit="snapshotDetail.project.unit" :planning-date="snapshotDetail.project.planning_date"
      :stage="editingStage" :submitting="publishing" :global-streak-enabled="streakEnabled && (recovery?.accountGame?.global_streak.enabled ?? true)"
      :game-mode-enabled="gameEnabled && !!preferences?.snapshot.value" :api-error="duplicateStage ? t('Этап с таким именем уже существует.') : failed ? t('Не удалось сохранить изменения.') : null"
      :server-conflict="!!stageConflict" @reconcile="reconcileStage"
      @close="stageDraft = null" @submit="publishStage">
      <template #server-version>
        <details v-if="remoteStage">
          <summary>{{ t('Проверенная облачная версия') }}</summary>
          <ProjectMetadataSummary :metadata="remoteStage" />
        </details>
      </template>
    </StageDialog>
    <article v-if="!busy && !resource && result && !inlineDocument && !canEditMap && !editing && !gameOnly && !detail" :class="{ 'cloud-reader': workspace }" data-testid="cloud-project-metadata">
      <h3>{{ result.metadata.name }}</h3>
      <button v-if="workspace && result.planHead && !result.nativeBootstrap && writable.stage" type="button" class="nf-button" data-shortcut="edit" data-testid="edit-project" @click="editPlan">{{ t('Параметры проекта') }}</button>
      <p v-if="result.empty && showProject" class="cloud-reader__notice" data-testid="cloud-project-empty">{{ emptyProject[locale.language] }}</p>
      <p v-else-if="!result.planHead && !result.materials">{{ words.partial }}</p>
      <dl v-if="showProject" class="project-facts">
        <dt>{{ t('Цель') }}</dt><dd>{{ result.metadata.goal ?? t('Без лимита') }}</dd>
        <dt>{{ t('Единица прогресса') }}</dt><dd>{{ t(unitLabels[result.metadata.unit] ?? 'Нет данных') }}</dd>
        <dt>{{ t('Цель на день') }}</dt><dd>{{ result.metadata.personal_goal }}</dd>
        <dt>{{ t('Статус') }}</dt><dd>{{ t(result.metadata.status) }}</dd>
        <dt>{{ t('Дедлайн') }}</dt><dd>{{ result.metadata.deadline ?? '—' }}</dd>
      </dl>
    </article>
    <MapRevisionChoice v-if="resource && recovery && remoteMaps.length" ref="mapChoice"
      :maps="remoteMaps" :stages="recovery.stages" :project="recovery.project.name" :busy="publishing" @choose="chooseMap" />
    <NotesPage ref="notesPage" v-if="!busy && resource && recovery" :cloud="cloudNotes" />
    <article v-else-if="!busy && (recovery || emptyGame)" :class="{ 'cloud-reader': workspace && !gameOnly }" data-testid="cloud-project-notes">
      <template v-if="recovery">
      <h3 v-if="!result && !gameOnly && !detail && !inlineDocument">{{ recovery.project.name }}</h3>
      <p v-if="workspace && !paused && !gameOnly && !busy && !progressWritable && !writable.document && !writable.map && !writable.note && !writable.stage" class="cloud-reader__notice">{{ readOnlyLabels[locale.language] }}</p>
      <nav v-if="!workspace && !inlineDocument && !gameOnly && !detail && (recovery.stages.length || result?.planHead)" class="cloud-reader__stages" :aria-label="stageLabels[locale.language].stages" data-testid="cloud-stage-list">
        <button class="nf-button nf-button--secondary" type="button" :aria-pressed="selectedStage === null" data-testid="cloud-project-notes-select" @click="changeStage(null)">{{ stageLabels[locale.language].project }}</button>
        <button v-for="stage in recovery.stages" :key="stage.id" class="nf-button nf-button--secondary" type="button" :data-stage-id="stage.id" :aria-pressed="selectedStage === stage.id" @click="changeStage(stage.id)">{{ stage.name }}</button>
        <button v-if="!inlineDocument && !canEditMap && writable.stage && (!result?.nativeBootstrap || result.structure)" class="nf-button" data-testid="create-stage" type="button" :disabled="progressSaving" @click="result ? editWebStage() : editStage(true)">+ {{ t('Добавить этап') }}</button>
        <button v-if="!inlineDocument && !canEditMap && writable.stage && selectedStageInfo" class="nf-button nf-button--secondary" data-shortcut="edit" data-testid="edit-stage" type="button" :disabled="progressSaving" @click="result ? editWebStage(selectedStageInfo?.id) : editStage(false)"><IonIcon :icon="createOutline" />{{ t('Изменить') }}</button>
      </nav>
      <p v-if="result && showTexts && !writable.document">{{ t('Для публикации документов все зарегистрированные устройства должны поддерживать синхронизацию документов.') }}</p>
      <div v-if="detail && entity" data-testid="cloud-project-metadata">
        <div :data-testid="current ? 'cloud-progress-read' : undefined">
          <ProjectOverview :phone="phone && workspace" :text-disabled="publishing || progressSaving || entity.work_method === 'sync'"
            @open="openResource" :displayed-streak-entity="displayedStreak"
            :displayed-streak-scope="displayedStreak?.parent_project_id ? 'stage' : 'project'" :project="detail.project" :detail-entity="entity" cloud :is-shared-project="sharedProject"
            :unknown-total="detail.unknown.includes(entity.id)">
            <nav class="project-actions" :class="{ 'project-actions--wide': workspace && !phone }" :aria-label="t('Действия проекта')">
              <button v-if="!(phone && workspace) && (selectedStage || !recovery.stages.length)" class="nf-button nf-button--secondary project-notes-button" type="button" data-panel="notes" @click="navigate('notes')"><IonIcon :icon="journalOutline" />{{ t('Заметки и карта') }}</button>
              <button v-if="!(phone && workspace) && (selectedStage || !recovery.stages.length) && entity.work_method !== 'sync'" class="nf-button nf-button--secondary project-notes-button" type="button" data-panel="texts" :disabled="publishing || progressSaving" @click="openTextEditor"><IonIcon :icon="documentTextOutline" />{{ t('Текст') }}</button>
              <ProgressShareMenu v-if="!detail.unknown.includes(entity.id)" :caption="phone && workspace ? t('Поделиться') : undefined"
                :label="t('Поделиться прогрессом «{name}»', { name: entity.name })"
                :title="entity.infinite ? t('Для проекта без цели нельзя создать картинку прогресса') : undefined"
                :busy="sharingProgress" :disabled="entity.infinite"
                @copy="exportProgress(entity, 'clipboard', selectedStage ? detail.project.name : undefined)"
                @save="exportProgress(entity, 'download', selectedStage ? detail.project.name : undefined)" />
              <button v-if="!sharedProject && entity.status !== 'завершен' && !selectedStage && canEditPlan && materialGate.stage" class="nf-button nf-button--secondary" type="button" data-shortcut="edit" data-testid="edit-project" :disabled="publishing || progressSaving" @click="editPlan"><IonIcon :icon="createOutline" />{{ t('Изменить') }}</button>
              <button v-if="!sharedProject && entity.status !== 'завершен' && selectedStageInfo && writable.stage" class="nf-button nf-button--secondary" type="button" data-shortcut="edit" data-testid="edit-stage" :disabled="progressSaving" @click="result ? editWebStage(selectedStageInfo.id) : editStage(false)"><IonIcon :icon="createOutline" />{{ t('Изменить') }}</button>
              <button v-if="!sharedProject && !selectedStage && entity.status !== 'завершен' && canEditPlan" class="nf-button nf-button--secondary"
                type="button" data-shortcut="archive" data-testid="archive-project" :disabled="publishing || progressSaving || !writable.stage"
                @click="changeStatus(entity.status === 'в архиве' ? 'активен' : 'в архиве')">
                <IonIcon :icon="entity.status === 'в архиве' ? refreshOutline : archiveOutline" />
                {{ entity.status === 'в архиве' ? t('Вернуть в активные') : t('В архив') }}
              </button>
              <button v-if="!sharedProject && entity.status !== 'завершен'" class="nf-button" type="button" data-shortcut="complete" data-testid="complete-project"
                :title="!canComplete ? t('Чтобы завершить проект, сначала достигните его цели.') : undefined"
                :disabled="!canComplete || publishing || progressSaving || !writable.stage || (selectedStage ? !result?.planHead : !canEditPlan)"
                @click="changeStatus('завершен')"><IonIcon :icon="checkmarkCircleOutline" />{{ t('Завершить') }}</button>
              <button v-if="!sharedProject || selectedStage" class="nf-button project-delete-button" type="button" disabled :title="t('Недоступно')">
                <IonIcon :icon="trashOutline" />{{ t(sharedProject ? 'Удалить источник' : 'Удалить проект') }}
              </button>
            </nav>
          </ProjectOverview>
          <StageWorkspace v-if="!selectedStage" cloud :project="detail.project" :streaks-enabled="streakEnabled && recovery.accountGame?.global_streak.enabled !== false" :busy="progressSaving || publishing"
            :stage-sort="preferences?.snapshot.value?.values.frontend_stage_sort" @sort="saveStageSort"
            :allow-complete="!!result?.planHead && canEditPlan && writable.stage" @complete="changeStatus('завершен', $event.id)"
            :allow-reorder="writable.stage && !!result?.planHead && !!result.structure?.order"
            @reorder="reorderStages" @edit="result ? editWebStage($event.id) : editStage(false, $event.id)" :unknown-totals="detail.unknown"
            :sharing="sharingProgress" @copy="exportProgress($event, 'clipboard', detail.project.name)"
            @save="exportProgress($event, 'download', detail.project.name)"
            :allow-add="writable.stage && (!result?.nativeBootstrap || !!result.structure)"
            @add="result ? editWebStage() : editStage(true)" @open="changeStage($event.id)" />
          <ProgressWorkspace v-if="progressEntity && (progressChain || !detail.unknown.includes(progressEntity.id))"
            v-model="progressSelection" :key="entity.id" :project="detail.project"
            :busy="progressSaving || publishing" :submitting="progressSaving && !removingProgress" :fixed-stage-id="selectedStage" :text-symbols="textSymbols" :read-only="!canWriteProgress"
            :success="progressFeedback"
            :error="progressSaveFailed ? t('Не удалось сохранить изменения.') : null"
            @record="saveProgress(progressChain, {total: $event.new_total})"
            @remove="progressChain && saveProgress(progressChain, { remove: $event })" />
        </div>
        <StatisticsWorkspace v-if="statistics || (!selectedStage && detail.project.stages.length)" v-model:entity-id="statsId" :statistics="statistics"
          :project="detail.project" :fixed-stage-id="selectedStage" />
      </div>
      </template>
      <template v-if="(!workspace && showProject) || panel === 'game'" >
        <section v-if="panel === 'game' && gameWritable && gameSource && !accountGame" class="cloud-reader__panel" data-testid="game-empty">
          <button class="nf-button" type="button" data-testid="start-game" :disabled="publishing || gameWriteFailed" @click="tradeItem(0, 'start')">{{ t('Игровой режим') }} · {{ t('Начать') }}</button>
          <p v-if="gameWriteFailed" role="alert">{{ t('Не удалось сохранить изменения.') }}
            <button type="button" class="nf-button" @click="openRecovery">{{ t('Обновить') }}</button>
          </p>
        </section>
        <StatePanel v-else-if="panel === 'game' && !accountGame && !recovery?.games?.some(value => value.event.header.stage_id === selectedStage)"
          data-testid="game-empty" :title="t('Игровой режим')" :message="recovery?.games?.length ? t('Выберите этап') : missingGame[locale.language]" />
        <h3 v-if="!gameOnly && (accountGame || recovery?.games?.length)">{{ t('Игровой режим') }}</h3>
        <GameTabPanel v-model="gameTab" cloud :profile="panel === 'game' && accountGame ? gameProfile(accountGame) : undefined">
          <BrowserAccountGameRead :hide-streak="!streakEnabled" :day="planningDay" v-if="accountGame" :value="accountGame" :view="showProject ? 'all' : gameTab"
            :inventory-category="preferences?.snapshot.value?.values.inventory_filter" @inventory-category="saveInventoryCategory"
            :skills-writable="skillsWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            :awards-writable="awardsWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            :quests-writable="questsWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            :bank-writable="bankWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @award="performGameAction"
            @quest="performGameAction"
            @bank="performGameAction"
            :sessions-writable="sessionsWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @session="performGameAction"
            :specialty-writable="specialtyWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @specialize="performGameAction"
            :daily-writable="dailyWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            :creative-writable="creativeWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @creative="performGameAction({kind:'creative',choice:$event})"
            @focus-challenge="performGameAction({kind:'challenge_focus'})"
            @daily="performGameAction({kind:'daily',id:$event})"
            :weekly-writable="weeklyWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @weekly="performGameAction({kind:'weekly',key:$event})"
            :surge-writable="surgeWritable && gameWritable && !gameWriteFailed && !publishing && !!gameSource?.game"
            @increase-skill="performGameAction({skill:$event})"
            @activate-surge="performGameAction('creative_surge')"
            :interactive-inventory="!!(gameWritable && gameSource?.game && !showProject)" />
          <p v-if="panel === 'game' && gameTab === 'shop' && accountGame && !gameWritable">{{ readOnlyLabels[locale.language] }}</p>
          <LotteryTicketDialog :draws="lotteryDraws" @close="lotteryDraws = []" />
          <BrowserGameShop v-if="gameWritable && gameSource?.game && accountGame"
            :inventory-category="preferences?.snapshot.value?.values.inventory_filter" @inventory-category="saveInventoryCategory"
            :state="gameSource.game.state" :view="showProject ? 'shop' : gameTab" :busy="publishing || !!editing"
            :bank-writable="bankWritable" :borrow="(tenths, days) => performGameAction({kind:'bank', operation:'credit', tenths, days, flag:false})"
            :token-writable="tokenWritable" :item-effect-writable="itemEffectWritable" :equipment-writable="equipmentWritable" :consumables-writable="consumablesWritable" :failed="gameWriteFailed" :trade="tradeItem" @freeze="gameTab = 'overview'" @refresh="openRecovery" />
          <template v-if="!gameOnly && (showProject || gameTab === 'overview')">
            <BrowserProjectGameRead v-for="value in recovery?.games?.filter(value => value.event.header.stage_id === selectedStage)"
              :key="value.event.header.event_id" :day="planningDay" :value="value" />
          </template>
        </GameTabPanel>
      </template>
      <template v-if="recovery">
      <template v-if="showProject && !workspace">
        <p v-if="progressSaveFailed" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
        <BrowserProgressRead v-for="value in recovery.progress?.filter(value => value.stage_id === selectedStage)" :key="value.event_id" :value="value"
          :writable="progressWritable && (value.stage_id !== null || !recovery.stages.length)" :busy="progressSaving"
          @save="saveProgress(value, $event)" />
      </template>
      <section v-if="inlineDocument && entity" data-testid="cloud-document-read">
        <BrowserDocumentEditor ref="manuscript" :account-id="session.currentIdentity?.local_account_id" :key="(selectedStage ?? projectId) + ':' + editorGeneration" :initial="inlineDocument"
          :remote="remoteDocument" :accept-head="acceptDocumentHead" :entity="entity" :exists="stageDocuments.length > 0"
          :title="selectedStage ? recovery.project.name + ': ' + entity.name : entity.name"
          :persist="publish" :busy="publishing || progressSaving" :failed="failed || progressSaveFailed"
          :recorded="progressSaved" :recordable="canWriteProgress && entity.work_method === 'app'"
          @dirty="dirty = $event; if ($event) progressSaved = false" @back="navigate('project')" @record="saveProgress(current, {total: $event, document: true})" />
      </section>
      <section v-else-if="showTexts && (stageDocuments.length || panel === 'texts')" class="cloud-reader__panel" data-testid="cloud-document-list">
        <h4>{{ panel === 'texts' ? t('Тексты') : documentLabels[locale.language] }}</h4>
        <p v-if="needsDocumentStage">{{ t('У проекта с этапами нет отдельного текста.') }}</p>
        <p v-if="!stageDocuments.length" class="cloud-reader__notice">{{ t('Нет данных') }}</p>
        <div v-else class="cloud-reader__stages">
          <button v-for="document in stageDocuments" :key="document.id" class="nf-button nf-button--secondary" type="button" :data-document-id="document.id" :aria-pressed="selectedDocument === document.id" @click="selectedDocument = document.id">{{ document.title }}</button>
        </div>
      </section>
      <section v-if="!inlineDocument && showTexts && activeDocument" class="cloud-reader__panel" data-testid="cloud-document-read">
        <h5>{{ activeDocument.title }}</h5>
        <NFDocumentEditor v-if="workspace && documentForReading" :key="activeDocument.id" :initial-content="documentForReading" :translate="t" read-only />
        <p v-else data-testid="cloud-document-text" style="white-space: pre-wrap">{{ documentText(activeDocument.content_json) }}</p>
      </section>
      <section v-if="!workspace && projectMap" data-testid="cloud-map-read">
        <h4>{{ t('Карта') }}</h4>
        <MindMapEditor :key="selectedMap?.event_id" :map="projectMap" secure-read-only :persist="refuseMapWrite" :import-x-mind="refuseMapWrite" />
        <ul data-testid="cloud-map-annotations"><li v-for="annotation in mapAnnotations" :key="annotation.node">
          <strong>{{ annotation.title }}</strong><span v-for="tag in annotation.tags" :key="tag"> {{ tag }}</span>
          <ul><li v-for="item in annotation.checklist" :key="item.id">{{ item.checked ? '☑' : '☐' }} {{ item.text }}</li></ul>
        </li></ul>
      </section>
      <template v-if="!workspace">
        <h4>{{ recoveryLabels[locale.language].heading }}</h4>
        <section v-for="note in stageNotes" :key="note.id">
          <h5>{{ note.title }}</h5>
          <iframe v-if="note.content_format === 'html'" data-testid="cloud-note-html" :title="note.title" sandbox="" referrerpolicy="no-referrer" :srcdoc="noteHtmlDocument(note.content)" style="width: 100%; min-height: 12rem; border: 0" />
          <p v-else style="white-space: pre-wrap">{{ note.content }}</p>
        </section>
      </template>
      </template>
    </article>
  </section>
</template>

<style scoped src="@/components/projects/project-actions.css"></style>
<style scoped>
.detail-workspace { min-height: 0; align-self: start; align-content: start; }
.detail-workspace > .back-link { align-self: start; }
.back-link { justify-self: start; background: transparent; margin-bottom: calc(var(--nf-space-5) - var(--nf-space-4)); }
.project-actions { margin-bottom: 3.5rem; }
.project-actions.project-actions--wide { display: flex; }
.cloud-reader { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--nf-space-4); min-width: 0; overflow-wrap: anywhere; }
.cloud-reader h3, .cloud-reader h4, .cloud-reader h5, .cloud-reader p { margin: 0; }
.cloud-reader h3 { font: 1.5rem var(--nf-font-serif); }
[data-testid="cloud-project-read"] { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: var(--nf-space-4); }
[data-testid="cloud-project-metadata"].cloud-reader { display: flex; flex-wrap: wrap; align-items: center; }
.cloud-reader h3 { flex: 1 1 16rem; }
.cloud-reader :is(.project-facts, form, [data-testid="cloud-project-empty"]) { flex-basis: 100%; }
.project-facts { margin: 0; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: .5rem 1rem; padding: 1rem; background: var(--nf-color-surface); border-radius: 1rem; border: 1px solid var(--nf-color-border); }
.project-facts dt { grid-row: 1; color: var(--nf-color-text-muted); font-size: .875rem; }
.project-facts dd { margin: 0; font-weight: 600; }
@media (max-width: 900px) {
  .project-facts { grid-template-columns: 1fr 1fr; }
  .project-facts dt { grid-row: auto; }
}
.cloud-reader__panel > button { justify-self: start; }
.cloud-reader__refresh { justify-self: start; }
.cloud-reader__notice { color: var(--nf-color-text-muted); }
.cloud-reader__stages { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); }
.cloud-reader__stages [aria-pressed='true'] { border-color: var(--nf-color-primary); color: var(--nf-color-primary); }
form.cloud-reader__panel label { display: grid; gap: var(--nf-space-1); min-width: 0; }
form.cloud-reader__panel :is(input, select) { min-width: 0; padding: .6rem; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: .5rem; }
.cloud-reader__panel { display: grid; gap: var(--nf-space-3); min-width: 0; }
.cloud-reader__notes { display: grid; gap: var(--nf-space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr)); }
.cloud-reader__notes iframe { width: 100%; min-height: 12rem; border: 0; }
.cloud-reader__note-text { white-space: pre-wrap; }
</style>
