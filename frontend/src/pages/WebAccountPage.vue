<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'
import { webSettingsAdapter, webSettingsKey } from "@/platform/web/webSettingsAdapter"
import { onBeforeUnmount, provide, nextTick, watchPostEffect, computed, defineAsyncComponent, ref, shallowRef } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import NotificationCenter from '@/components/ui/NotificationCenter.vue'
import NotificationStack from '@/components/ui/NotificationStack.vue'
import AppShell from '@/layouts/AppShell.vue'
import ProjectMetadataSummary from '@/components/settings/ProjectMetadataSummary.vue'
import { webProjectSyncKey } from '@/components/settings/projectSync'
import AdminPanelButton from '@/components/settings/AdminPanelButton.vue'
import PublicLegalLink from '@/components/agreement/PublicLegalLink.vue'
import CloudLegalDocuments from '@/components/agreement/CloudLegalDocuments.vue'
import CloudProjectList from '@/components/settings/CloudProjectList.vue'
import FriendlyStatus from '@/components/settings/FriendlyStatus.vue'
import CloudAccountActions from '@/components/settings/CloudAccountActions.vue'
import BrowserCloudAccountCard from '@/components/settings/BrowserCloudAccountCard.vue'
import { webAccountSession } from '@/platform/web/webAccountSession'
import { webSearchNavigationKey } from '@/search/navigation'

const HelpPage = defineAsyncComponent(() => import('./HelpPage.vue'))
const route = useRoute()
const router = useRouter()
const locale = useLocaleStore()
const t = locale.translate
const session = webAccountSession()
const unlocked = ref(session.status === 'unlocked')
const activityLabel = {
  ru: 'Даю согласие на отправку статистики активности из этой вкладки до блокировки или выхода из аккаунта.',
  en: 'I agree to send activity statistics from this tab until I lock it or sign out.',
  es: 'Acepto enviar estadísticas de actividad desde esta pestaña hasta que la bloquee o cierre sesión.',
  de: 'Ich stimme zu, dass dieser Tab Aktivitätsstatistiken sendet, bis ich ihn sperre oder mich abmelde.',
  fr: 'J’accepte l’envoi de statistiques d’activité depuis cet onglet jusqu’au verrouillage ou à la déconnexion.',
  pt_BR: 'Concordo em enviar estatísticas de atividade desta aba até bloqueá-la ou sair da conta.',
}
const activityDocument = shallowRef(session.activityDocument)
const activityEnabled = ref(false)
function toggleActivity(event: Event) {
  const field = event.target as HTMLInputElement
  if (!field.checked) return session.disableActivity()
  const signal = activityDocument.value && session.enableActivity(activityDocument.value)
  if (!signal) { field.checked = false; return }
  activityEnabled.value = true
  signal.addEventListener('abort', () => {
    activityEnabled.value = false
    activityDocument.value = session.activityDocument
  }, { once: true })
  // Only install listeners while opted in. Exclude interactions with the
  // consent control itself, especially the click that withdraws permission.
  function foreground(event: Event) {
    if (!event.isTrusted || !unlocked.value || document.hidden
      || (event.target instanceof Element && event.target.closest('.activity-consent'))) return
    void session.recordActivity().catch(() => { /* Activity reporting must not interrupt writing. */ })
  }
  for (const name of ['pointerdown', 'keydown', 'wheel']) {
    window.addEventListener(name, foreground, { signal, passive: true, capture: true })
  }
}
onBeforeUnmount(() => { if (activityEnabled.value) session.disableActivity() })
provide(webSettingsKey, webSettingsAdapter(session, unlocked))
const history = (signal: AbortSignal, mark?: string[]) => session.notifications(signal, mark)
const helpOpen = computed(() => route.name === 'web-workspace' && route.query.section === 'help')
const section = computed(() => {
  const value = route.query.section
  return value === 'texts' || value === 'notes' || value === 'maps' || value === 'game' ? value : 'project'
})
const accountCard = ref<InstanceType<typeof BrowserCloudAccountCard> | null>(null)
const notificationHost = computed(() => helpOpen.value ? null : accountCard.value?.notificationHost)
provide(webProjectSyncKey, {
  enabled: id => accountCard.value?.syncEnabled(id),
  busy: () => !accountCard.value || accountCard.value.syncChanging,
  async setEnabled(id, enabled) {
    if (!accountCard.value) throw new Error('key_locked')
    await accountCard.value.changeSync(id, enabled)
  },
})

// Web keeps detail identifiers out of routes. Reuse only the Desktop route
// metadata, including on same-URL history traversal and language changes.
watchPostEffect(() => {
  const current = router.currentRoute.value
  if (current.name !== 'web-workspace' || !unlocked.value) return
  const card = accountCard.value
  const opened = card?.projectOpen
  const sectionName = current.query.section
  let name = 'projects'
  if (sectionName === 'settings' || sectionName === 'help' || sectionName === 'game') name = sectionName
  else if (sectionName === 'maps') name = opened ? 'global-project-map' : 'maps'
  else if (sectionName === 'notes') name = opened ? 'global-project-notes' : 'notes'
  else if (sectionName === 'texts') name = opened ? 'document' : 'texts'
  else if (opened) name = card.locationInSection()?.stage ? 'stage-detail' : 'project-detail'
  const title = router.getRoutes().find(record => record.name === name)?.meta.title
  document.title = typeof title === 'string' ? `${t(title)} · worta` : 'worta'
})

const canLeave = () => session.status !== 'unlocked' || (accountCard.value?.canLeave() ?? true)
// App.vue mounts this page outside RouterView, so component route guards
// never receive the workspace transitions. Scope the guard to this mount.
// Keep project and document identifiers out of browser history and URLs.
// Vue Router changes position before guards on traversal, after guards on push.
const entries = new Map<number, { path: string; project: boolean; location: ReturnType<Card['locationInSection']> }>()
let position: number = window.history.state?.position
const traversals = new WeakSet<object>()
const removeNavigationGuard = router.beforeEach((to, from) => {
  if (window.history.state?.position !== position) traversals.add(to)
  return !from.meta.webAccount || canLeave()
})
const removeHistoryGuard = router.afterEach(async (to, from, failure) => {
  if (failure) return
  const previous = position
  position = window.history.state?.position
  const card = accountCard.value
  if (!unlocked.value || !card || from.name !== 'web-workspace' || to.name !== from.name) return
  if (previous === position) return
  entries.set(previous, { path: from.fullPath, project: card.projectResource, location: card.locationInSection() })
  if (!traversals.has(to)) {
    for (const index of entries.keys()) if (index >= position) entries.delete(index)
    return
  }
  const target = entries.get(position)
  await nextTick()
  if (!unlocked.value || card !== accountCard.value || router.currentRoute.value !== to) return
  if (to.query.section === 'settings' || to.query.section === 'help') return
  await card.restoreSection(target?.path === to.fullPath ? target.location : null, !!target?.project)
})
onBeforeUnmount(() => { removeNavigationGuard(); removeHistoryGuard() })

async function checkpoint() {
  const card = accountCard.value
  const failure = await router.push({ path: route.path, query: route.query, force: true })
  return !failure && unlocked.value && accountCard.value === card
}

// Like the three Desktop section paths, scoped to this unlocked tab.
type Card = InstanceType<typeof BrowserCloudAccountCard>
const positions = new Map<string, { path: string; location: ReturnType<Card['locationInSection']> }>()
const projects = '/cloud'
const remembered = new Set([projects, '/cloud?section=maps', '/cloud?section=notes'])
async function navigate(home: string, result?: NonNullable<ReturnType<Card['locationInSection']>>) {
  const card = accountCard.value
  if (!card || !unlocked.value) return false
  const path = route.fullPath
  const origin = card.projectResource ? projects : path
  const prior = card.locationInSection()
  const target = origin === home || result ? undefined : positions.get(home)
  const destination = target?.path ?? home
  if (destination === path) {
    // Two search results can share the same URL. Keep Back and the save guard
    // working exactly as when opening a project from its section.
    if (!await (result ? checkpoint() : canLeave())) return false
  } else if (await router.push(destination)) return false
  if (!unlocked.value || card !== accountCard.value || route.fullPath !== destination) return false
  if (remembered.has(origin)) {
    if (prior && origin !== home) positions.set(origin, { path, location: prior })
    else positions.delete(origin)
  }
  if (remembered.has(home) || home === '/cloud?section=texts')
    await card.restoreSection(result ?? target?.location ?? null, home === projects)
  if (result && card.locationInSection()?.id !== result.id) throw new Error('project_unavailable')
  return true
}

provide(webSearchNavigationKey, async ({ kind, projectId, stageId, documentId }) => {
  if (kind === 'document' && !documentId) throw new Error('document_unavailable')
  const section = kind === 'document' ? 'texts' : kind === 'note' ? 'notes' : kind === 'map' ? 'maps' : ''
  return navigate(section ? `/cloud?section=${section}` : projects, {
    id: projectId, stage: stageId ?? undefined, document: documentId ?? undefined,
  })
})

function syncRoute(status: typeof session.status): void {
  unlocked.value = status === 'unlocked'
  activityDocument.value = session.activityDocument
  if (!unlocked.value) { positions.clear(); entries.clear() }
  const target = status === 'unlocked' ? 'web-workspace' : 'web-login'
  if (route.name !== target && route.meta.webAccount) void router.replace({ name: target,
    ...(unlocked.value && route.hash && (section.value === 'notes' || section.value === 'maps')
      ? { query: { section: section.value }, hash: route.hash } : {}) })
}
</script>

<template>
  <AppShell cloud-workspace :cloud-search="accountCard?.loadSearch"
    :search-loading="accountCard?.refreshingProjects || accountCard?.selectionLoading"
    :project-open="accountCard?.projectOpen" :project-resource="accountCard?.projectResource" :cloud-streak="accountCard?.globalStreak" :locked="!unlocked || route.name !== 'web-workspace'" @cloud-navigate="navigate" @new-project="accountCard?.newProject()">
    <template #account>
      <section v-if="accountCard" class="cloud-sync-card" aria-labelledby="web-account-heading">
        <div class="settings-card__heading"><h2 id="web-account-heading">{{ t('Облачная синхронизация') }}</h2></div>
        <PublicLegalLink />
        <div v-if="unlocked && activityDocument" class="activity-consent">
          <CloudLegalDocuments :documents="[activityDocument]" readonly collapsed />
          <label>
            <input type="checkbox" autocomplete="off" :checked="activityEnabled" @change="toggleActivity" />
            {{ activityLabel[locale.language] }}
          </label>
        </div>
        <p v-if="accountCard.connectedUsername" class="cloud-sync-card__account">{{ t('Подключён аккаунт') }}: <strong>{{ accountCard.connectedUsername }}</strong></p>
        <AdminPanelButton v-if="unlocked && session.canAdminister" />
        <CloudAccountActions :busy="accountCard.busy" :refreshing="accountCard.refreshingProjects"
          @refresh="accountCard.loadCloudCatalog()" @lock="accountCard.lock()" @logout="accountCard.logout()" />
        <p v-if="accountCard.error || accountCard.projectRefreshError" role="alert">{{ accountCard.error || accountCard.projectRefreshError }}</p>
        <CloudProjectList v-if="accountCard.accountProjects" :projects="accountCard.accountProjects" :capacity="accountCard.capacity" :error="accountCard.projectRefreshError"
          :loading="accountCard.selectionLoading" @open="accountCard.refreshSelection()" :empty-message="accountCard.noProjects" v-slot="{ project }">
          <section class="metadata-authority" :data-metadata-state="project.status" :aria-label="t('Настройки проекта в облаке')">
            <button type="button" class="nf-button nf-button--secondary" :disabled="accountCard.busy || accountCard.refreshingProjects"
              @click="accountCard.inspectProject(project.projectId)">{{ t('Проверить настройки') }}</button>
            <p v-if="project.status === 'loading'" role="status">{{ t('Загружаем с сервера…') }}</p>
            <FriendlyStatus v-else-if="project.status === 'active'" domain="metadata" code="active" subsystem="projects" />
            <FriendlyStatus v-else :code="project.error || 'unknown_error'" subsystem="projects" />
            <details v-if="project.metadata">
              <summary>{{ t('Проверенная облачная версия') }}</summary>
              <ProjectMetadataSummary :metadata="project.metadata" />
            </details>
          </section>
        </CloudProjectList>
      </section>
    </template>
    <div class="web-account" :class="{ 'web-account--workspace': route.name === 'web-workspace' }">
      <h1 v-if="route.name !== 'web-workspace'">worta</h1>
      <HelpPage v-if="helpOpen" />
      <BrowserCloudAccountCard v-show="!helpOpen" ref="accountCard" :checkpoint="checkpoint" :session="session" :section="section" :workspace-page="route.name === 'web-workspace'" @status-change="syncRoute"
        @navigate="router.push({ query: { ...route.query, section: $event === 'project' ? undefined : $event } })" />
    </div>
  </AppShell>
  <template v-if="unlocked && route.name === 'web-workspace'">
    <Teleport :to="notificationHost || 'body'" :disabled="!notificationHost">
      <NotificationCenter :cloud="history" :refresh-section="helpOpen ? undefined : accountCard?.refreshSection"
        :catalog-loading="accountCard?.refreshingProjects" :refresh-disabled="accountCard?.refreshDisabled" />
    </Teleport>
    <NotificationStack />
  </template>
</template>

<style scoped>
.metadata-authority { display: grid; min-width: 0; gap: var(--nf-space-2); }
.metadata-authority h4, .metadata-authority p { margin: 0; }
.cloud-sync-card { display: grid; min-width: 0; gap: var(--nf-space-3); }
.cloud-sync-card__account { margin: 0; overflow-wrap: anywhere; }
.activity-consent { display: grid; min-width: 0; gap: .5rem; }
.activity-consent label { display: flex; align-items: flex-start; gap: .5rem; font-size: .9rem; line-height: 1.4; }
.activity-consent input { flex: 0 0 auto; margin: .1rem 0 0; width: 1.1rem; height: 1.1rem; accent-color: var(--nf-color-primary); }
.web-account--workspace :deep(.document-editor-view__header) { padding-inline-end: 3.75rem; }
.web-account { max-width: 32rem; width: 100%; margin: 0 auto; padding: clamp(2rem, 7vh, 5rem) 1.25rem; }
.web-account h1 { display: grid; justify-items: center; gap: .5rem; margin: 0 0 .5rem; color: var(--worta-wordmark); font: 700 clamp(2.2rem, 6vw, 3rem) Arial, sans-serif; }
.web-account h1::before { content: ''; width: 6rem; height: 6rem; border-radius: 1.35rem; background: url('/icons/icon-192.webp') center / cover no-repeat; box-shadow: 0 12px 30px rgb(0 0 0 / 12%); }
.web-account:not(.web-account--workspace) :deep(.settings-card) { padding: clamp(1.5rem, 5vw, 2.5rem); border-radius: 1.25rem; box-shadow: 0 16px 48px rgb(0 0 0 / 7%); }
.web-account:not(.web-account--workspace) :deep(.settings-card__heading) { text-align: center; }
.web-account:not(.web-account--workspace) :deep(.settings-card:has([data-status="logged_out"]) .settings-card__heading) { display: none; }
.web-account:not(.web-account--workspace) :deep(.settings-card:has([data-status="logged_out"])) { padding-top: 1rem; }
.web-account:not(.web-account--workspace) :deep([data-status]) { text-align: center; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs) { display: grid; gap: 1rem; align-items: stretch; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs label) { min-width: 0; gap: .45rem; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs input:not([type=checkbox])) { width: 100%; min-height: 3rem; padding: .7rem .85rem; border: 1px solid var(--nf-color-border); border-radius: .65rem; background: var(--nf-color-surface); color: var(--nf-color-text); }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs input:focus-visible) { outline: 2px solid var(--nf-color-primary); outline-offset: 2px; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs button) { min-height: 3rem; margin-top: .25rem; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs a) { justify-self: center; }
.web-account--workspace:has(.detail-workspace, .projects-workspace, .game-workspace, .resource-hub, .texts, .notes-workspace, .document-editor-view) { max-width: none; padding: 0; }
.web-account--workspace { max-width: 90rem; padding: clamp(1rem, 4vw, 3rem); }
.web-account:not(.web-account--workspace) :deep(div.browser-cloud-account__inputs) { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: center; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs) { width: 100%; }
.web-account:not(.web-account--workspace) :deep(form.browser-cloud-account__inputs label.browser-preference) { display: flex; align-items: center; justify-content: center; cursor: pointer; }
.web-account :deep(.browser-preference input) { width: 1.1rem; height: 1.1rem; accent-color: var(--nf-color-primary); }
</style>
