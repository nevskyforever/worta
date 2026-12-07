<script setup lang="ts">
import BrowserAccountGameRead, { type GameWorkspaceView } from './BrowserAccountGameRead.vue'
import BrowserProjectGameRead from './BrowserProjectGameRead.vue'
import { RouterLink, routerKey } from 'vue-router'
import { IonIcon } from '@ionic/vue'
import { arrowBackOutline, documentTextOutline } from 'ionicons/icons'
import StageWorkspace from '@/components/projects/StageWorkspace.vue'
import BrowserCloudProjectOverview from './BrowserCloudProjectOverview.vue'
import { cloudProjectPresentation } from '@/platform/web/cloudProjectPresentation'
import BrowserProgressRead from './BrowserProgressRead.vue'
import MindMapEditor from '@/components/notes/MindMapEditor.vue'
import NoteCard from '@/components/notes/NoteCard.vue'
import StatePanel from '@/components/ui/StatePanel.vue'
import type { MindMapResponse, JsonObject } from '@/types/notes'
import { onBeforeUnmount, onMounted, ref, computed, defineAsyncComponent, inject, nextTick, watch } from 'vue'
import type { BrowserCloudAccountSession } from '@/platform/web/cloudAccountSession'
import type { TiptapDocument } from '@/types/documents'
import type { BrowserProgressView } from '@/platform/web/progressView'
import type { GameShopCommand } from '@/cloud/gameShop'
import { cloudDocumentForReading, cloudNoteCard, readCloudWorkspaceProject } from '@/platform/web/cloudWorkspaceReader'
import { ApiError } from '@/api/client'
import { BrowserCloudReadError, type BrowserCloudProjectRead } from '@/platform/web/cloudRead'
import { BrowserPersistenceError } from '@/platform/web/persistence'
import { BrowserReplayError } from '@/platform/web/replayRecords'
import { useLocaleStore } from '@/stores/locale'
import type { SupportedLanguage } from '@/types/api'
const props = defineProps<{ session: BrowserCloudAccountSession; projectId: string; autoOpenRecovery?: boolean; workspace?: boolean; section?: 'project' | 'texts' | 'notes' | 'game' }>()
const emit = defineEmits<{ invalidated: []; metadataChanged: []; projection: [value: { progress?: BrowserProgressView; stageCount: number } | null] }>()
const locale = useLocaleStore(), t = locale.translate
const router = inject(routerKey, null)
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
const emptyGame: Record<SupportedLanguage, string> = {
  ru: 'В облаке пока нет игровых данных',
  en: 'No game data in the cloud yet',
  es: 'Aún no hay datos del juego en la nube',
  de: 'In der Cloud sind noch keine Spieldaten vorhanden',
  fr: 'Aucune donnée de jeu dans le cloud pour le moment',
  pt_BR: 'Ainda não há dados do jogo na nuvem',
}
// Keep only text and basic formatting; the opaque-origin sandbox is a second barrier
// against scripts, network access and access to the authenticated parent page.
function noteHtmlDocument(content: string): string {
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
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"></head><body>${output.innerHTML}</body></html>`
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
const metadataMissing = 'Настройки проекта ещё не опубликованы в облаке. Откройте проект в Desktop и синхронизируйте его.'
const documentLabels: Record<SupportedLanguage, string> = {
  ru: 'Документы', en: 'Documents', es: 'Documentos', de: 'Dokumente', fr: 'Documents', pt_BR: 'Documentos',
}
// Only authenticated Tiptap text is presented. No source HTML, URLs or mark
// attributes enter the DOM; Vue escapes even literal markup inside text nodes.
function documentText(node: Record<string, unknown>): string {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : ''
  if (node.type === 'hardBreak') return '\n'
  const content = Array.isArray(node.content) ? node.content.map(child => documentText(child as Record<string, unknown>)).join('') : ''
  return content + (['paragraph', 'heading', 'codeBlock'].includes(String(node.type)) ? '\n' : '')
}
const showProject = computed(() => !props.section || props.section === 'project')
const showGame = computed(() => !props.workspace || props.section === 'game')
const showTexts = computed(() => !props.workspace || !props.section || props.section === 'texts')
const showNotes = computed(() => !props.workspace || !props.section || props.section === 'notes')
const selectedDocument = ref<string | null>(null)
const stageDocuments = computed(() => recovery.value?.documents?.filter(document => document.stage_id === selectedStage.value) ?? [])
const selectedMap = computed(() => recovery.value?.maps?.find(map => map.project_id === props.projectId && map.stage_id === selectedStage.value))
const mapAnnotations = computed(() => Object.entries(selectedMap.value?.annotations ?? {}).map(([node, value]) => ({ node, ...(value as { title: string; tags: string[]; checklist: { id: string; text: string; checked: boolean }[] }) })))
const projectMap = computed<MindMapResponse | null>(() => {
  const value = selectedMap.value
  return value ? { project_id: props.projectId, stage_id: selectedStage.value, name: recovery.value!.project.name, data: value.data as JsonObject,
    combined: false, read_only: true, has_empty_completed_stage_map: false } : null
})
const refuseMapWrite = async (): Promise<never> => { throw new Error('read_only') }
const activeDocument = computed(() => stageDocuments.value.find(document => document.id === selectedDocument.value)
  ?? (props.workspace && showTexts.value ? stageDocuments.value[0] : undefined))
const documentForReading = computed(() => activeDocument.value && cloudDocumentForReading(activeDocument.value))
const stageNotes = computed(() => recovery.value?.notes.filter(note => note.stage_id === selectedStage.value) ?? [])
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
function selectStage(id: string | null): void {
  if (id === selectedStage.value || draft.value || stageDraft.value) return
  selectedStage.value = id
  selectedDocument.value = props.section === 'texts' ? stageDocuments.value[0]?.id ?? null : null
  documentSaved.value = false
  rememberStage()
}
const recoveryError = ref(false)
const recovery = ref<Awaited<ReturnType<BrowserCloudAccountSession['readRecoveryProject']>> | null>(null)
const progressWritable = ref(false)
const progressSaving = ref(false)
const progressSaveFailed = ref(false)
const gameWritable = ref(false), gameSaving = ref(false), gameSaveFailed = ref(false)
const gameSaved = ref(false)
const gameView = ref<GameWorkspaceView>('overview')
const gameViews = computed(() => [
  { key: 'overview' as const, label: 'Обзор' },
  { key: 'inventory' as const, label: 'Инвентарь' },
  ...(gameWritable.value ? [{ key: 'shop' as const, label: 'Магазин' }] : []),
])
const selectedGameView = computed(() => gameViews.value.some(view => view.key === gameView.value) ? gameView.value : 'overview')
const gameScopes = computed(() => new Set(recovery.value?.games?.map(game => game.event.header.stage_id)))
const displayedStages = computed(() => props.section === 'game'
  ? recovery.value?.stages.filter(stage => gameScopes.value.has(stage.id)) ?? []
  : recovery.value?.stages ?? [])
const displayedGameStage = computed(() => props.section !== 'game' || gameScopes.value.has(selectedStage.value)
  ? selectedStage.value
  : gameScopes.value.has(null) ? null : displayedStages.value[0]?.id)

const stageDraft = ref<{ name: string; goal: number | ''; deadline: string } | null>(null)
const stageSaving = ref(false)
const stageNameInput = ref<HTMLInputElement | null>(null)
async function openStageDraft() {
  if (draft.value || stageDraft.value) return
  stageDraft.value = { name: '', goal: '', deadline: '' }
  stageSaveFailed.value = false
  await nextTick()
  stageNameInput.value?.focus()
}
const stageSaveFailed = ref(false)
const stageRetryRequired = ref(false)
const verifiedProgress = computed(() => recovery.value?.progress?.find(value => value.stage_id === selectedStage.value))
const progressStageIds = computed(() => recovery.value?.progress?.flatMap(value => value.stage_id ? [value.stage_id] : []) ?? [])
const projectOverview = computed(() => {
  const project = recovery.value?.project, metadata = result.value?.metadata
  if (!project && !metadata) return null
  const settings = metadata ?? { ...project!, deadline: typeof project?.payload?.deadline === 'string' ? project.payload.deadline : null }
  return cloudProjectPresentation(props.projectId, settings, recovery.value?.progress?.find(value => value.stage_id === null),
    recovery.value?.stages.map(stage => cloudProjectPresentation(stage.id, { ...stage.settings, name: stage.name },
      recovery.value?.progress?.find(value => value.stage_id === stage.id))))
})
const activeOverview = computed(() => projectOverview.value?.stages.find(stage => stage.id === selectedStage.value) ?? projectOverview.value)
watch(recovery, latest => {
  if (props.workspace) emit('projection', latest ? { stageCount: latest.stages.length, progress: latest.progress?.find(value => value.stage_id === null) } : null)
})
const canAddStage = computed(() => props.workspace && showProject.value
  && (recovery.value?.project.status ?? (result.value?.empty ? result.value.metadata.status : undefined)) === 'активен'
  && typeof props.session.createStage === 'function')
const documentWritable = ref(false)
const documentSaving = ref(false)
const documentSaved = ref(false)
const documentSaveFailed = ref(false)
const documentRetryRequired = ref(false)
const documentChanged = ref(false)
const comparisonLoaded = ref(false)
const draft = ref<{ stageId: string | null; parentId: string | null; initial: TiptapDocument; content: TiptapDocument; resolution?: { entityId: string; eventId: string; tips: string[] } } | null>(null)
const documentConflict = computed(() => recovery.value?.documentConflicts?.find(tips =>
  tips.some(value => value.header.stage_id === selectedStage.value)))
const mayEditDocument = computed(() => documentWritable.value && props.workspace && !documentConflict.value &&
  (activeDocument.value ? !!recovery.value?.documentHeads?.[activeDocument.value.id] : !stageDocuments.value.length))
const comparisonDocument = computed(() => comparisonLoaded.value ? stageDocuments.value[0] : undefined)
function clearDocumentStatus() {
  documentSaveFailed.value = documentRetryRequired.value = documentChanged.value = comparisonLoaded.value = false
}
function editDocument() {
  if (!mayEditDocument.value || draft.value) return
  const initial: TiptapDocument = activeDocument.value ? cloudDocumentForReading(activeDocument.value, true) :
    { type: 'doc', content: [{ type: 'paragraph' }] }
  draft.value = { stageId: selectedStage.value,
    parentId: activeDocument.value ? recovery.value!.documentHeads![activeDocument.value.id]! : null,
    initial, content: initial }
  documentSaved.value = false
  clearDocumentStatus()
}
function resolveDocument(event: NonNullable<typeof documentConflict.value>[number]) {
  if (!documentWritable.value || !documentConflict.value || !event.document || event.header.stage_id !== selectedStage.value || draft.value) return
  const initial = cloudDocumentForReading(event.document, true)
  draft.value = { stageId: selectedStage.value, parentId: null, initial, content: initial,
    resolution: { entityId: event.header.entity_id, eventId: event.header.event_id, tips: documentConflict.value.map(value => value.header.event_id) } }
  documentSaved.value = false
  clearDocumentStatus()
}
function protectDocumentDraft(event: BeforeUnloadEvent) {
  if (!draft.value && !stageDraft.value) return
  event.preventDefault()
  event.returnValue = true
}
function canLeave(): boolean {
  return !documentSaving.value && !stageSaving.value && !stageRetryRequired.value && (!(draft.value || stageDraft.value) || window.confirm(t('Есть несохранённые изменения.')))
}
defineExpose({ canLeave })
function cancelDocument() {
  draft.value = null
  clearDocumentStatus()
}
async function compareDocument() {
  const signal = controller?.signal
  if (!signal || signal.aborted || !draft.value || documentSaving.value) return
  documentSaving.value = true
  try {
    const updated = await props.session.readRecoveryProject(props.projectId, signal)
    if (signal.aborted) return
    recovery.value = updated
    result.value = null
    comparisonLoaded.value = true
    documentSaveFailed.value = false
  } catch {
    if (!signal.aborted) documentSaveFailed.value = true
  } finally { documentSaving.value = false }
}
function keepDocumentDraft() {
  if (!draft.value || !comparisonLoaded.value || documentConflict.value) return
  const latest = comparisonDocument.value
  const head = latest && recovery.value?.documentHeads?.[latest.id]
  if (latest && !head) return
  draft.value.parentId = head ?? null
  draft.value.resolution = undefined
  clearDocumentStatus()
}
async function saveDocument() {
  const value = draft.value, signal = controller?.signal
  if (!value || !signal || signal.aborted || documentSaving.value || documentChanged.value) return
  documentSaving.value = true
  documentSaveFailed.value = false
  try {
    const updated = await props.session.saveDocument(props.projectId, value.stageId, value.parentId, value.content, signal, value.resolution)
    if (signal.aborted) return
    recovery.value = updated
    result.value = null
    selectedDocument.value = updated.documents.find(document => document.stage_id === value.stageId)?.id ?? null
    draft.value = null
    clearDocumentStatus()
    documentSaved.value = true
  } catch (cause) {
    if (!signal.aborted) {
      documentSaveFailed.value = true
      documentChanged.value = cause instanceof BrowserCloudReadError && cause.code === 'document_changed'
        || cause instanceof ApiError && ['web_document_snapshot_changed', 'web_document_parent_changed'].includes(cause.code)
      documentRetryRequired.value = cause instanceof ApiError && (cause.status === 0 || cause.status >= 500)
        || (cause instanceof BrowserCloudReadError || cause instanceof BrowserReplayError) && cause.code === 'connection_failed'
    }
  } finally { documentSaving.value = false }
}
let controller: AbortController | null = null
let disposed = false
const unsubscribe = props.session.onRevoked(() => {
  draft.value = null; clearDocumentStatus(); controller?.abort(); result.value = null; recovery.value = null; selectedDocument.value = null; error.value = null; recoveryError.value = false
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
async function openRecovery(): Promise<void> {
  if (disposed || draft.value || stageDraft.value) return
  documentWritable.value = false; documentSaved.value = false
  const priorDocument = selectedDocument.value, priorSelection = selectedStage.value, hadRecovery = recovery.value !== null
  controller?.abort(); const active = new AbortController(); controller = active
  result.value = null; recovery.value = null; selectedDocument.value = null; error.value = null; recoveryError.value = true; busy.value = true
  progressWritable.value = false; progressSaveFailed.value = false
  gameWritable.value = false; gameSaveFailed.value = false; gameSaved.value = false
  try {
    const opened = props.workspace
      ? await readCloudWorkspaceProject(props.session, props.projectId, active.signal)
      : { kind: 'project' as const, project: await props.session.readRecoveryProject(props.projectId, active.signal) }
    if (props.workspace && typeof props.session.documentWriteReady === 'function') {
      const ready = await props.session.documentWriteReady(active.signal).catch(() => false)
      if (!active.signal.aborted && props.session.status === 'unlocked') documentWritable.value = ready
    }
    if (opened.kind !== 'project') {
      if (!active.signal.aborted && props.session.status === 'unlocked') {
        result.value = opened.metadata
        if (opened.kind === 'metadata') {
          const { cause } = opened
          error.value = cause instanceof BrowserCloudReadError || cause instanceof BrowserPersistenceError || cause instanceof BrowserReplayError ? cause.code : 'unsafe_history'
        }
      }
      return
    }
    const value = opened.project
    if (!active.signal.aborted && props.session.status === 'unlocked') {
      recovery.value = value
      const remembered = hadRecovery ? priorSelection : props.workspace && showProject.value ? null : rememberedStage()
      selectedStage.value = remembered === null || value.stages.some(stage => stage.id === remembered)
        ? remembered! : value.games?.some(game=>game.event.header.stage_id===null) || value.progress?.some(progress => progress.stage_id === null) || value.notes.some(note => note.stage_id === null) || value.documents?.some(document => document.stage_id === null) || value.maps?.some(map => map.project_id === props.projectId && map.stage_id === null) ? null : value.stages[0]?.id ?? null
      selectedDocument.value = value.documents?.some(document => document.id === priorDocument && document.stage_id === selectedStage.value)
        ? priorDocument : props.section === 'texts' ? stageDocuments.value[0]?.id ?? null : null
      rememberStage()
      if (props.workspace && value.progress?.length) {
        const ready = await props.session.progressWriteReady(active.signal).catch(() => false)
        if (!active.signal.aborted && props.session.status === 'unlocked') progressWritable.value = ready
      }
      if (props.workspace && value.accountGameHead) {
        const ready = await props.session.gameWriteReady(active.signal).catch(() => false)
        if (!active.signal.aborted && props.session.status === 'unlocked') gameWritable.value = ready
      }
    }
  } catch (cause) {
    if (active.signal.aborted) return
    if (props.session.status !== 'unlocked') { emit('invalidated'); return }
    error.value = cause instanceof BrowserCloudReadError || cause instanceof BrowserPersistenceError || cause instanceof BrowserReplayError ? cause.code : 'unsafe_history'
  } finally { if (controller === active) busy.value = false }
}
async function saveStage(): Promise<void> {
  const value = stageDraft.value, signal = controller?.signal
  if (!value || !value.name.trim() || !signal || signal.aborted || stageSaving.value || draft.value) return
  stageSaving.value = true
  stageSaveFailed.value = false
  try {
    const updated = await props.session.createStage(props.projectId, {
      name: value.name, goal: typeof value.goal === 'number' ? value.goal : null, deadline: value.deadline || null,
    }, signal)
    if (signal.aborted) return
    result.value = null
    recovery.value = updated.project
    stageDraft.value = null
    stageRetryRequired.value = false
    selectStage(updated.stageId)
    emit('metadataChanged')
  } catch {
    if (!signal.aborted) {
      stageSaveFailed.value = true
      stageRetryRequired.value = props.session.stageCreatePending(props.projectId)
    }
  } finally { stageSaving.value = false }
}
async function tradeGame(command: GameShopCommand) {
  const signal = controller?.signal, head = recovery.value?.accountGameHead
  if (!signal || signal.aborted || !head || !gameWritable.value || gameSaving.value || progressSaving.value) return
  gameSaving.value = true
  gameSaveFailed.value = false
  gameSaved.value = false
  try {
    const updated = await props.session.saveGameShop(props.projectId, head, command, signal)
    if (!signal.aborted) {
      recovery.value = updated
      gameSaved.value = true
    }
  } catch {
    if (!signal.aborted) gameSaveFailed.value = true
  } finally { gameSaving.value = false }
}
async function saveProgress(progress: BrowserProgressView, action: { total: number } | { remove: string }) {
  if (!controller || controller.signal.aborted || progressSaving.value || gameSaving.value || !progressWritable.value) return
  const signal = controller.signal
  progressSaving.value = true; progressSaveFailed.value = false
  try {
    const updated = await props.session.saveProgress(props.projectId, progress.stage_id, progress.event_id, action, signal)
    if (!signal.aborted) recovery.value = updated
  } catch {
    if (!signal.aborted) progressSaveFailed.value = true
  } finally { progressSaving.value = false }
}
onMounted(() => { window.addEventListener('beforeunload', protectDocumentDraft); if (props.autoOpenRecovery) void openRecovery(); else void open() })
watch(() => props.projectId, () => { if (props.autoOpenRecovery) void openRecovery() })
onBeforeUnmount(() => { window.removeEventListener('beforeunload', protectDocumentDraft); disposed = true; unsubscribe(); controller?.abort(); result.value = null; recovery.value = null; selectedDocument.value = null })
</script>

<template>
  <section data-testid="cloud-project-read" :data-project-id="projectId">
    <template v-if="!workspace">
      <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="open">{{ busy ? t('Загружаем с сервера…') : words.open }}</button>
      <button data-testid="cloud-notes-open" class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="openRecovery">{{ recoveryLabels[locale.language].open }}</button>
    </template>
    <StatePanel v-if="workspace && busy" :title="t('Загружаем с сервера…')" loading />
    <div v-if="error" class="cloud-reader__problem">
      <p role="alert" :data-read-code="error">{{ error === 'metadata_missing' ? t(metadataMissing) : error === 'connection_failed' ? words.network : error === 'document_recovery_unavailable' ? documentUnavailable[locale.language] : recoveryError ? recoveryLabels[locale.language].unavailable : `${words.blocked} · ${error}` }}</p>
      <button v-if="workspace" class="nf-button nf-button--secondary" type="button" @click="openRecovery">{{ t('Повторить загрузку') }}</button>
    </div>
    <article v-if="result" data-testid="cloud-project-metadata">
      <BrowserCloudProjectOverview v-if="workspace && showProject && projectOverview" :project="projectOverview">
        <div class="cloud-reader__stages">
          <slot name="project-actions" />
          <RouterLink v-if="router && result.empty" class="nf-button nf-button--secondary cloud-reader__text-link" :to="{ name: 'web-workspace', query: { section: 'texts' } }">
            <IonIcon :icon="documentTextOutline" aria-hidden="true" />{{ t('Текст') }}
          </RouterLink>
        </div>
      </BrowserCloudProjectOverview>
      <h3 v-else>{{ result.metadata.name }}</h3>
      <button v-if="workspace && result.empty" :disabled="!!draft || !!stageDraft" class="nf-button nf-button--secondary cloud-reader__refresh" type="button" data-testid="cloud-project-refresh" @click="openRecovery">{{ t('Обновить') }}</button>
      <StatePanel v-if="result.empty && !showProject" data-testid="cloud-project-empty"
        :title="section === 'notes' ? t('Заметок пока нет') : section === 'game' ? emptyGame[locale.language] : emptyProject[locale.language]" />
      <span v-else-if="result.empty && workspace" class="visually-hidden" data-testid="cloud-project-empty">{{ emptyProject[locale.language] }}</span>
      <button v-if="result.empty && showTexts && mayEditDocument && !draft" class="nf-button nf-button--secondary" type="button" @click="editDocument">{{ t('Создать') }}</button>
      <p v-if="!result.empty && !workspace">{{ words.partial }}</p>
      <dl v-if="!result.empty && !workspace">
        <dt>{{ t('Цель') }}</dt><dd>{{ result.metadata.goal ?? t('Без лимита') }}</dd>
        <dt>{{ t('Статус') }}</dt><dd>{{ result.metadata.status }}</dd>
        <dt>{{ t('Дедлайн') }}</dt><dd>{{ result.metadata.deadline ?? '—' }}</dd>
      </dl>
    </article>
    <article v-if="recovery" :class="{ 'cloud-reader': workspace }" data-testid="cloud-project-notes">
      <template v-if="workspace && showProject && activeOverview">
        <button v-if="selectedStage !== null" class="nf-button nf-button--quiet cloud-reader__refresh" type="button" @click="selectStage(null)">
          <IonIcon :icon="arrowBackOutline" aria-hidden="true" />{{ t('Этапы') }}
        </button>
        <BrowserCloudProjectOverview :project="activeOverview" :progress="verifiedProgress"
          :parent="selectedStage !== null ? recovery.project.name : undefined">
          <div class="cloud-reader__stages">
            <slot v-if="selectedStage === null" name="project-actions" />
            <RouterLink v-if="router" class="nf-button nf-button--secondary" :to="{ name: 'web-workspace', query: { section: 'texts' } }">
              <IonIcon :icon="documentTextOutline" aria-hidden="true" />{{ t('Текст') }}
            </RouterLink>
            <button class="nf-button nf-button--quiet" type="button" data-testid="cloud-project-refresh"
              :disabled="progressSaving || !!draft || !!stageDraft" @click="openRecovery">{{ t('Обновить') }}</button>
          </div>
        </BrowserCloudProjectOverview>
      </template>
      <template v-else>
        <h3>{{ recovery.project.name }}</h3>
        <button v-if="workspace" class="nf-button nf-button--secondary cloud-reader__refresh" type="button" data-testid="cloud-project-refresh" :disabled="gameSaving || progressSaving || !!draft || !!stageDraft" @click="openRecovery">{{ t('Обновить') }}</button>
      </template>
      <nav v-if="section === 'game' && recovery.accountGame" class="cloud-reader__stages" :aria-label="t('Игра')" data-testid="cloud-game-navigation">
        <button v-for="view in gameViews" :key="view.key" class="nf-button nf-button--secondary" type="button"
          :data-game-view="view.key" :aria-pressed="selectedGameView === view.key" @click="gameView = view.key">{{ t(view.label) }}</button>
      </nav>
      <nav v-if="displayedStages.length && (!workspace || !showProject) && (section !== 'game' || selectedGameView === 'overview')" class="cloud-reader__stages" :aria-label="stageLabels[locale.language].stages" data-testid="cloud-stage-list">
        <button v-if="section !== 'game' || gameScopes.has(null)" class="nf-button nf-button--secondary" type="button"
          :disabled="!!draft || stageSaving" :aria-pressed="(section === 'game' ? displayedGameStage : selectedStage) === null" data-testid="cloud-project-notes-select" @click="selectStage(null)">{{ stageLabels[locale.language].project }}</button>
        <button v-for="stage in displayedStages" :key="stage.id" class="nf-button nf-button--secondary" type="button" :data-stage-id="stage.id"
          :disabled="!!draft || stageSaving" :aria-pressed="(section === 'game' ? displayedGameStage : selectedStage) === stage.id" @click="selectStage(stage.id)">{{ stage.name }}</button>
      </nav>
      <StageWorkspace v-if="workspace && showProject && selectedStage === null && projectOverview"
        :project="projectOverview" cloud :can-add="canAddStage" :busy="stageSaving || !!draft || !!stageDraft"
        :progress-stage-ids="progressStageIds" @open="selectStage($event.id)" @add="openStageDraft" />
      <template v-if="showGame">
        <p v-if="gameSaveFailed && section === 'game'" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
        <p v-else-if="section === 'game' && (gameSaving || gameSaved)" role="status">{{ t(gameSaving ? 'Сохранение…' : 'Сохранено') }}</p>
        <BrowserAccountGameRead v-if="recovery.accountGame" :value="recovery.accountGame"
          :view="section === 'game' ? selectedGameView : undefined"
          :writable="section === 'game' && gameWritable" :busy="gameSaving || progressSaving" @trade="tradeGame" />
        <template v-if="section !== 'game' || selectedGameView === 'overview'">
          <BrowserProjectGameRead v-for="value in recovery.games?.filter(value => value.event.header.stage_id === displayedGameStage)" :key="value.event.header.event_id" :value="value" />
        </template>
        <StatePanel v-if="section === 'game' && !recovery.accountGame && !recovery.games?.length" :title="emptyGame[locale.language]" />
      </template>
      <template v-if="showProject">
        <p v-if="progressSaveFailed" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
        <section v-if="workspace && !verifiedProgress && !recovery.progress?.length" class="cloud-reader__panel">
          <h4>{{ t('Прогресс') }}</h4>
          <p>{{ t('Записей прогресса пока нет.') }}</p>
        </section>
        <BrowserProgressRead v-for="value in recovery.progress?.filter(value => value.stage_id === selectedStage)" :key="value.event_id" :value="value"
          :writable="progressWritable && (value.stage_id !== null || !recovery.stages.length)" :busy="progressSaving"
          @save="saveProgress(value, $event)" />
      </template>
      <section v-if="showTexts && (workspace && section === 'texts' ? stageDocuments.length !== 1 || documentConflict : stageDocuments.length || mayEditDocument || documentConflict)" class="cloud-reader__panel" data-testid="cloud-document-list">
        <h4>{{ section === 'texts' ? t('Текст документа') : documentLabels[locale.language] }}</h4>
        <template v-if="!stageDocuments.length">
          <button v-if="mayEditDocument && !draft" class="nf-button nf-button--secondary" type="button" @click="editDocument">{{ t('Создать') }}</button>
          <StatePanel v-else-if="!draft && !documentConflict" :title="t('Нет данных')" />
        </template>
        <div v-else class="cloud-reader__stages">
          <button v-for="document in stageDocuments" :key="document.id" class="nf-button nf-button--secondary" type="button" :data-document-id="document.id" :disabled="!!draft" :aria-pressed="activeDocument?.id === document.id" @click="selectedDocument = document.id">{{ document.title }}</button>
        </div>
      </section>
      <section v-if="showTexts && documentConflict && !draft" class="cloud-reader__panel">
        <h5>{{ t('Версии различаются') }}</h5>
        <article v-for="version in documentConflict" :key="version.header.event_id">
          <p>{{ new Date(version.header.updated_at).toLocaleString(locale.language.replace('_', '-')) }}</p>
          <template v-if="version.document">
            <NFDocumentEditor :initial-content="cloudDocumentForReading(version.document)" :translate="t" read-only />
            <button v-if="documentWritable && version.header.stage_id === selectedStage" class="nf-button nf-button--secondary" type="button" @click="resolveDocument(version)">{{ t('Выбрать') }}</button>
          </template>
        </article>
      </section>
      <section v-if="showTexts && activeDocument && !draft" class="cloud-reader__panel" data-testid="cloud-document-read">
        <header class="cloud-reader__document-heading">
          <h4>{{ activeDocument.title }}</h4>
          <button v-if="mayEditDocument" class="nf-button nf-button--secondary" type="button" data-testid="cloud-document-edit-action" @click="editDocument">{{ t('Изменить') }}</button>
        </header>
        <NFDocumentEditor v-if="workspace && documentForReading" :key="activeDocument.id" :initial-content="documentForReading" :translate="t" read-only />
        <p v-else data-testid="cloud-document-text" style="white-space: pre-wrap">{{ documentText(activeDocument.content_json) }}</p>
      </section>
      <section v-if="showProject && projectMap" data-testid="cloud-map-read">
        <h4>{{ t('Карта') }}</h4>
        <MindMapEditor :key="recovery.maps?.find(map => map.stage_id === selectedStage)?.event_id" :map="projectMap" secure-read-only :persist="refuseMapWrite" :import-x-mind="refuseMapWrite" />
        <ul data-testid="cloud-map-annotations"><li v-for="annotation in mapAnnotations" :key="annotation.node">
          <strong>{{ annotation.title }}</strong><span v-for="tag in annotation.tags" :key="tag"> {{ tag }}</span>
          <ul><li v-for="item in annotation.checklist" :key="item.id">{{ item.checked ? '☑' : '☐' }} {{ item.text }}</li></ul>
        </li></ul>
      </section>
      <section v-if="workspace && showNotes && (stageNotes.length || section === 'notes')" class="cloud-reader__panel">
        <h4>{{ recoveryLabels[locale.language].heading }}</h4>
        <StatePanel v-if="!stageNotes.length" :title="t('Заметок пока нет')" />
        <div v-else class="cloud-reader__notes">
          <NoteCard v-for="note in stageNotes" :key="note.id" :note="cloudNoteCard(note)" reading>
            <iframe v-if="note.content_format === 'html'" data-testid="cloud-note-html" :title="note.title" sandbox="" referrerpolicy="no-referrer" :srcdoc="noteHtmlDocument(note.content)" />
            <p v-else class="cloud-reader__note-text">{{ note.content }}</p>
          </NoteCard>
        </div>
      </section>
      <template v-if="!workspace">
        <h4>{{ recoveryLabels[locale.language].heading }}</h4>
        <section v-for="note in stageNotes" :key="note.id">
          <h5>{{ note.title }}</h5>
          <iframe v-if="note.content_format === 'html'" data-testid="cloud-note-html" :title="note.title" sandbox="" referrerpolicy="no-referrer" :srcdoc="noteHtmlDocument(note.content)" style="width: 100%; min-height: 12rem; border: 0" />
          <p v-else style="white-space: pre-wrap">{{ note.content }}</p>
        </section>
      </template>
    </article>
    <StageWorkspace v-if="result?.empty && workspace && showProject && projectOverview" :project="projectOverview"
      cloud :can-add="canAddStage" :busy="stageSaving || !!draft || !!stageDraft" @add="openStageDraft" />
    <section v-if="canAddStage && stageDraft && !draft" class="cloud-reader__panel">
      <form class="cloud-stage-form" data-testid="cloud-stage-create-form" @submit.prevent="saveStage">
        <label>{{ t('Название') }} <input ref="stageNameInput" v-model="stageDraft.name" required maxlength="512" :disabled="stageSaving || stageRetryRequired" /></label>
        <label>{{ t('Цель') }} <input v-model.number="stageDraft.goal" type="number" min="0" max="9007199254740991" step="any" :disabled="stageSaving || stageRetryRequired" /></label>
        <label>{{ t('Дедлайн') }} <input v-model="stageDraft.deadline" type="date" :disabled="stageSaving || stageRetryRequired" /></label>
        <button class="nf-button" type="submit" :disabled="stageSaving || !stageDraft.name.trim()">{{ t(stageSaving ? 'Сохранение…' : stageRetryRequired ? 'Повторить' : 'Создать этап') }}</button>
        <button class="nf-button nf-button--secondary" type="button" :disabled="stageSaving || stageRetryRequired" @click="stageDraft = null">{{ t('Отмена') }}</button>
        <p v-if="stageSaveFailed" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
      </form>
    </section>
    <section v-if="showTexts && draft" class="cloud-reader__panel" data-testid="cloud-document-edit">
      <NFDocumentEditor :initial-content="draft.initial" :translate="t" inert-links :inert="documentSaving || documentRetryRequired"
        @update="draft && !documentRetryRequired && (draft.content = $event)" />
      <button v-if="!documentChanged" class="nf-button" type="button" :disabled="documentSaving" data-testid="cloud-document-save" @click="saveDocument">{{ t(documentRetryRequired ? 'Повторить' : draft.resolution ? 'Сохранить выбранный результат' : 'Сохранить текст') }}</button>
      <button v-if="documentChanged && !comparisonLoaded" class="nf-button" type="button" :disabled="documentSaving" @click="compareDocument">{{ t('Обновить') }}</button>
      <button class="nf-button nf-button--secondary" type="button" :disabled="documentSaving || documentRetryRequired" @click="cancelDocument">{{ t('Отмена') }}</button>
      <p v-if="documentSaveFailed" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
      <template v-if="comparisonLoaded">
        <p>{{ t('Версии различаются') }}</p>
        <template v-if="!documentConflict">
          <NFDocumentEditor v-if="comparisonDocument" :initial-content="cloudDocumentForReading(comparisonDocument)" :translate="t" read-only />
          <p v-else>{{ t('Нет данных') }}</p>
          <button class="nf-button nf-button--secondary" type="button" data-testid="cloud-document-keep-draft" @click="keepDocumentDraft">{{ t('Сохранить локальную версию как новое облачное изменение') }}</button>
        </template>
      </template>
    </section>
    <p v-if="showTexts && documentSaved" role="status">{{ t('Сохранено') }}</p>
  </section>
</template>

<style scoped>
.cloud-reader { display: grid; gap: var(--nf-space-4); min-width: 0; overflow-wrap: anywhere; }
.cloud-reader h3, .cloud-reader h4, .cloud-reader h5, .cloud-reader p { margin: 0; }
.cloud-reader h3 { font: clamp(1.5rem, 4vw, 2.4rem) var(--nf-font-serif); }
.cloud-reader__refresh { justify-self: start; }
.cloud-reader__notice { color: var(--nf-color-text-muted); }
.cloud-reader__stages { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); }
.cloud-reader__stages [aria-pressed='true'] { border-color: var(--nf-color-primary); color: var(--nf-color-primary); }
.cloud-stage-form { display: flex; flex-wrap: wrap; align-items: end; gap: var(--nf-space-3); }
.cloud-stage-form label { display: grid; gap: var(--nf-space-1); }
.cloud-reader__problem { padding: var(--nf-space-4); margin-block-end: var(--nf-space-4); border-radius: var(--nf-radius-md); background: var(--nf-color-surface); border: 1px solid var(--nf-color-border); }
.cloud-reader__problem p { margin: 0 0 var(--nf-space-3); }
.cloud-reader__text-link { justify-self: start; }
.cloud-reader__stages a { text-decoration: none; }
.cloud-reader__document-heading { display: flex; gap: var(--nf-space-3); flex-wrap: wrap; align-items: center; justify-content: space-between; }
.cloud-reader__panel { display: grid; gap: var(--nf-space-3); min-width: 0; }
.cloud-reader__notes { display: grid; gap: var(--nf-space-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr)); }
.cloud-reader__notes iframe { width: 100%; min-height: 12rem; border: 0; }
.cloud-reader__note-text { white-space: pre-wrap; }
</style>
