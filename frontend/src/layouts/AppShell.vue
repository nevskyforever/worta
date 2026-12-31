<script setup lang="ts">
import { shortcutKey } from "@/utils/shortcutKey"
import { webSettingsKey } from "@/platform/web/webSettingsAdapter"
import { inject, defineAsyncComponent, computed, nextTick, onBeforeMount, onBeforeUnmount, onMounted, ref, watch, watchEffect } from 'vue'
import { useLayoutQuery, webBottomNavigation } from '@/composables/useLayoutQuery'
import { useRoute, useRouter } from 'vue-router'
import { IonIcon, IonRouterOutlet } from '@ionic/vue'
import {
  chevronBackOutline,
  chevronForwardOutline,
  cloudOfflineOutline,
  codeSlashOutline,
  createOutline,
  documentTextOutline,
  journalOutline,
  folderOpenOutline,
  gitBranchOutline,
  helpCircleOutline,
  settingsOutline,
  searchOutline,
  sparklesOutline,
} from 'ionicons/icons'

import { currentPlatform } from '@/platform/runtime'
import QuickNoteCapture from '@/components/notes/QuickNoteCapture.vue'
import type { QuickNotesRepository } from '@/core/repositories/notes'
import { sqliteQuickNotes } from '@/infrastructure/sqlite/notesRepository'
import { useSearchNavigation } from '@/search/navigation'
import type { SearchLoader } from '@/search/types'
import { useNetworkStatus } from '@/composables/useNetworkStatus'
import { apiErrorMessage } from '@/api/client'
import { settingsApi } from '@/api/settings'
import DeveloperModeDialog from '@/components/developer/DeveloperModeDialog.vue'
import AppearanceControls from './AppearanceControls.vue'
import StreakBadge from '@/components/projects/StreakBadge.vue'
import GlobalStreakDialog from '@/components/projects/GlobalStreakDialog.vue'
import { projectsApi } from '@/api/projects'
import { announceDataChange, onDataChange } from '@/services/dataChanges'
import {
  isSupportedLanguage,
  useLocaleStore,
} from '@/stores/locale'
import {
  isThemePreference,
  useThemeStore,
  type ThemePreference,
} from '@/stores/theme'
import type { GlobalStreakLoader, GlobalStreakSummary, SupportedLanguage } from '@/types/api'
import type { GameState } from '@/types/game'

const GlobalSearch = defineAsyncComponent(() => import('@/search/GlobalSearch.vue'))
const CloudSettings = defineAsyncComponent(() => import('@/pages/SettingsPage.vue'))
const cloudSettings = inject(webSettingsKey,null)
const props = defineProps<{
  cloudQuickNotes?: QuickNotesRepository
  cloudSearch?: SearchLoader
  searchLoading?: boolean
  cloudWorkspace?: boolean
  locked?: boolean
  projectResource?: boolean
  projectOpen?: boolean
  cloudStreak?: GlobalStreakSummary | null
  loadCloudStreak?: GlobalStreakLoader
}>()
const emit = defineEmits<{ cloudNavigate: [home: string]; newProject: [] }>()
const { online } = useNetworkStatus()
const searchOpen = ref(false)
const canSearch = computed(() => !props.locked && (props.cloudWorkspace || currentPlatform() === 'tauri'))
const openResult = useSearchNavigation()
const loadSearch: SearchLoader = async (signal, retry) => {
  if (props.cloudWorkspace) {
    if (!props.cloudSearch || !online.value) throw new Error('unavailable')
    return props.cloudSearch(signal, retry)
  }
  return (await import('@/search/desktop')).loadDesktopSearch(signal)
}
watch(canSearch, enabled => { if (!enabled) searchOpen.value = false })
const route = useRoute()
const router = useRouter()
const theme = useThemeStore()
const locale = useLocaleStore()
const t = locale.translate
const searchModifier = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'
const quickNoteShortcut = /Mac/.test(navigator.platform) ? '⌘⌥N' : 'Ctrl+Alt+N'
const quickNoteOpen = ref(false)
const quickNotes = computed(() => {
  if (props.locked) return undefined
  if (props.cloudWorkspace) return props.cloudQuickNotes
  return currentPlatform() === 'tauri' ? sqliteQuickNotes : undefined
})
const showQuickNote = computed(() => quickNotes.value && (props.cloudWorkspace
  ? !props.projectOpen && (!route.query.section || route.query.section === 'notes')
  : route.name === 'projects' || route.name === 'notes'))
watch(quickNotes, repository => { if (!repository) quickNoteOpen.value = false })
const appIcon = '/icons/icon-192.webp'
const startupError = props.cloudWorkspace ? '' : window.__NFPROGRESS_RUNTIME__?.startupError ?? ''
const savingPreference = ref(false)
const preferenceError = ref<string | null>(null)
const developerAvailable = ref(false)
const developerDialogOpen = ref(false)
const globalStreak = ref<GlobalStreakSummary | null>(null)
let stopDataChanges: (() => void) | undefined
let writingDayTimer: number | undefined
let lastWritingDay: string | null = null
let writingDayRefreshInFlight = false
const WRITING_DAY_CHECK_INTERVAL_MS = 5 * 60 * 1000
const NOTES_WORKSPACE_ROUTES = new Set([
  'project-notes',
  'project-map',
  'global-project-notes',
  'global-project-map',
])
const hasBanner = computed(() => !online.value || Boolean(startupError))
const routerOutletKey = computed(() => (
  NOTES_WORKSPACE_ROUTES.has(String(route.name)) ? route.path : 'app'
))
const lastProjectPath = ref('/projects')
const lastMapsPath = ref('/maps')
const lastNotesPath = ref('/notes')
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'nfprogress.sidebar-collapsed'
const sidebarCollapsed = ref(true)
const bottomNavigation = useLayoutQuery(props.cloudWorkspace ? webBottomNavigation : '(max-width: 61.99rem)')
const appShell = ref<HTMLElement | null>(null)
let sidebarAnimationFrame: number | undefined
let sidebarAnimationToken = 0
try {
  const saved = sessionStorage.getItem('nfprogress:last-project-path')
  if (saved?.startsWith('/projects')) lastProjectPath.value = saved
  const savedMaps = localStorage.getItem('nfprogress:last-maps-path')
  const savedNotes = localStorage.getItem('nfprogress:last-notes-path')
  const savedSidebarState = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)
  if (savedSidebarState === 'true' || savedSidebarState === 'false') {
    sidebarCollapsed.value = savedSidebarState === 'true'
  }
  if (savedMaps?.startsWith('/maps')) lastMapsPath.value = savedMaps
  if (savedNotes?.startsWith('/notes')) lastNotesPath.value = savedNotes
} catch {
  // Session persistence is optional in restricted embedded webviews.
}
const navigationItems = computed(() => props.cloudWorkspace ? [
  { to: '/cloud', home: '/cloud', label: 'Проекты', mobileLabel: 'Проекты', icon: folderOpenOutline },
  { to: '/cloud?section=maps', home: '/cloud?section=maps', label: 'Карты', mobileLabel: 'Карты', icon: gitBranchOutline },
  { to: '/cloud?section=notes', home: '/cloud?section=notes', label: 'Заметки', mobileLabel: 'Заметки', icon: journalOutline },
  { to: '/cloud?section=texts', home: '/cloud?section=texts', label: 'Тексты', mobileLabel: 'Тексты', icon: documentTextOutline },
  { to: '/cloud?section=game', home: '/cloud?section=game', label: 'Игра', mobileLabel: 'Игра', icon: sparklesOutline },
  { to: '/cloud?section=help', home: '/cloud?section=help', label: 'Помощь', mobileLabel: 'Помощь', icon: helpCircleOutline },
  { to: '/cloud?section=settings', home: '/cloud?section=settings', label: 'Настройки', mobileLabel: 'Ещё', icon: settingsOutline },
] : [
  { to: lastProjectPath.value, home: '/projects', label: 'Проекты', mobileLabel: 'Проекты', icon: folderOpenOutline },
  { to: lastMapsPath.value, home: '/maps', label: 'Карты', mobileLabel: 'Карты', icon: gitBranchOutline },
  { to: lastNotesPath.value, home: '/notes', label: 'Заметки', mobileLabel: 'Заметки', icon: journalOutline },
  { to: '/texts', home: '/texts', label: 'Тексты', mobileLabel: 'Тексты', icon: documentTextOutline },
  { to: '/game', home: '/game', label: 'Игра', mobileLabel: 'Игра', icon: sparklesOutline },
  { to: '/help', home: '/help', label: 'Помощь', mobileLabel: 'Помощь', icon: helpCircleOutline },
  { to: '/settings', home: '/settings', label: 'Настройки', mobileLabel: 'Ещё', icon: settingsOutline },
] as const)
const sidebarToggleLabel = computed(() => (
  sidebarCollapsed.value ? t('Развернуть меню') : t('Свернуть меню')
))
const activeCloudPath = computed(() => props.projectResource ? '/cloud' : route.fullPath)
const sidebarStreak = computed(() => {
  if (props.locked) return null
  const streak = props.cloudWorkspace
    ? (route.query.section || props.projectOpen ? props.cloudStreak : null)
    : (route.name === 'projects' ? null : globalStreak.value)
  return streak?.enabled && streak.status !== 'Off' ? streak : null
})
const showStreak = ref(false)
watch(sidebarStreak, value => { if (!value) showStreak.value = false })

async function toggleSidebar(): Promise<void> {
  const shell = appShell.value
  const sidebar = shell?.querySelector<HTMLElement>('.sidebar')
  const startWidth = sidebar?.getBoundingClientRect().width

  sidebarAnimationToken += 1
  const animationToken = sidebarAnimationToken
  if (sidebarAnimationFrame !== undefined) {
    window.cancelAnimationFrame(sidebarAnimationFrame)
    sidebarAnimationFrame = undefined
  }

  if (shell && sidebar && startWidth) {
    shell.style.gridTemplateColumns = `${startWidth}px minmax(0, 1fr)`
  }

  sidebarCollapsed.value = !sidebarCollapsed.value
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(sidebarCollapsed.value))
  } catch { /* optional */ }

  if (!shell || !sidebar || !startWidth) return

  await nextTick()
  if (animationToken !== sidebarAnimationToken) return
  shell.style.removeProperty('grid-template-columns')
  const endWidth = sidebar.getBoundingClientRect().width
  shell.style.gridTemplateColumns = `${startWidth}px minmax(0, 1fr)`
  void shell.offsetWidth

  // Keep the transition visible even when the system asks to reduce motion;
  // use a shorter duration instead of removing the feedback entirely.
  const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 160 : 220
  const startedAt = performance.now()
  const animateSidebar = (now: number): void => {
    if (animationToken !== sidebarAnimationToken) return
    const progress = Math.min((now - startedAt) / duration, 1)
    const easedProgress = progress < 0.5
      ? 2 * progress ** 2
      : 1 - ((-2 * progress + 2) ** 2) / 2
    const width = startWidth + (endWidth - startWidth) * easedProgress
    shell.style.gridTemplateColumns = `${width}px minmax(0, 1fr)`
    if (progress < 1) {
      sidebarAnimationFrame = window.requestAnimationFrame(animateSidebar)
      return
    }
    shell.style.removeProperty('grid-template-columns')
    sidebarAnimationFrame = undefined
  }
  sidebarAnimationFrame = window.requestAnimationFrame(animateSidebar)
}

watch(() => route.fullPath, (path) => {
  if (props.cloudWorkspace) return
  try {
    if (path.startsWith('/projects')) {
      lastProjectPath.value = path
      sessionStorage.setItem('nfprogress:last-project-path', path)
    } else if (path.startsWith('/maps')) {
      lastMapsPath.value = path
      localStorage.setItem('nfprogress:last-maps-path', path)
    } else if (path.startsWith('/notes')) {
      lastNotesPath.value = path
      localStorage.setItem('nfprogress:last-notes-path', path)
    }
  } catch { /* optional */ }
}, { immediate: true })

function cloudNavigation(event: MouseEvent, home: string) {
  if (!props.cloudWorkspace || props.locked || event.defaultPrevented || event.button !== 0 ||
    event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  emit('cloudNavigate', home)
}

function returnToSectionHome(event: MouseEvent, home: string): void {
  if (props.cloudWorkspace) return
  const currentPath = route.fullPath.split(/[?#]/, 1)[0] ?? ''
  if (currentPath !== home && !currentPath.startsWith(`${home}/`)) return

  event.preventDefault()
  if (route.fullPath !== home) void router.push(home)
}

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
    || (target instanceof HTMLElement && target.isContentEditable)
}

function handleSearchKey(event: KeyboardEvent): void {
  if (quickNoteOpen.value) {
    // Let the dialog's native cancel event handle Escape before the underlying editor.
    if (event.key === 'Escape') event.stopImmediatePropagation()
    return
  }
  if (!canSearch.value || event.defaultPrevented || event.isComposing) return
  if (searchOpen.value && event.key === 'Escape') {
    // The document and notes editors also handle Escape in the capture phase.
    event.preventDefault()
    event.stopImmediatePropagation()
    searchOpen.value = false
    return
  }
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || shortcutKey(event) !== 'f'
    || isTypingTarget(event.target) || document.querySelector('ion-modal.show-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return
  event.preventDefault()
  searchOpen.value = true
}

function handleShortcut(event: KeyboardEvent): void {
  if (searchOpen.value || quickNoteOpen.value || isTypingTarget(event.target) || props.locked) return
  if (props.cloudWorkspace && document.querySelector('ion-modal.show-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return
  const key = shortcutKey(event)
  if (!key) return
  const modified = event.ctrlKey || event.metaKey
  // Option+N can report a dead key on macOS, even with Command held.
  if (modified && event.altKey && !event.shiftKey && (key === 'n' || (event.metaKey && event.code === 'KeyN'))) {
    if (!quickNotes.value || event.defaultPrevented || event.repeat
      || document.querySelector('ion-modal.show-modal, dialog[open], [role="dialog"][aria-modal="true"]')) return
    event.preventDefault()
    quickNoteOpen.value = true
    return
  }
  if (modified && key === 'd' && developerAvailable.value) {
    event.preventDefault()
    developerDialogOpen.value = true
    return
  }
  if (!modified && key !== 'delete') return
  if (modified && key === 'h' && !event.shiftKey) {
    event.preventDefault()
    if (props.cloudWorkspace) emit('cloudNavigate', '/cloud?section=help')
    else void router.push({ name: 'help' })
    return
  }
  if (modified && !event.altKey && key === 'n') {
    event.preventDefault()
    if (props.cloudWorkspace) {
      void router.push('/cloud').then(() => {
        if (route.fullPath === '/cloud' && !props.locked) emit('newProject')
      })
      return
    }
    void router.push({ name: 'projects' }).then(() => window.dispatchEvent(new Event('nfprogress:new-project')))
    return
  }
  const cloudActions = props.cloudWorkspace && !route.query.section
    ? document.querySelector('.web-projects__detail .project-actions') : null
  if (cloudActions || route.name === 'project-detail' || route.name === 'stage-detail') {
    const action = event.shiftKey && key === 'c' ? 'complete'
      : event.shiftKey && key === 's' ? 'statistics'
        : event.shiftKey && key === 'h' ? 'archive'
          : key === 's' ? 'sync'
      : key === 'e' ? 'edit'
        : key === 'delete' ? 'delete'
          : null
    if (cloudActions && action) {
      if (action === 'statistics') {
        event.preventDefault()
        document.querySelector('#statistics-heading')?.scrollIntoView({ behavior: 'smooth' })
        return
      }
      const button = cloudActions.querySelector<HTMLButtonElement>(`[data-shortcut="${action}"]`)
      if (button) {
        event.preventDefault()
        button.click()
      }
      return
    }
    if (action) {
      event.preventDefault()
      window.dispatchEvent(new CustomEvent<string>('nfprogress:project-shortcut', { detail: action }))
    }
  }
}

function publishDeveloperState(state: GameState): void {
  window.dispatchEvent(new CustomEvent<GameState>('nfprogress:game-state-updated', {
    detail: state,
  }))
  // A changed test clock recalculates project plans and streak statuses on the
  // backend. Refresh every active project view immediately.
  announceDataChange('projects')
}

async function refreshGlobalStreak(): Promise<void> {
  try {
    const settings = await settingsApi.get()
    if (settings.values.global_streak !== true) {
      globalStreak.value = null
      return
    }
    globalStreak.value = await projectsApi.globalStreak()
  } catch {
    globalStreak.value = null
  }
}

async function refreshWritingDay(): Promise<void> {
  if (writingDayRefreshInFlight) return
  writingDayRefreshInFlight = true
  try {
    // The backend owns the custom start-of-day rule. Polling this lightweight
    // summary keeps an already open workspace in sync even when no user
    // action happens at the writing-day boundary.
    const summary = await projectsApi.today()
    const previousDay = lastWritingDay
    lastWritingDay = summary.date
    if (previousDay !== null && previousDay !== summary.date) {
      // The global read commits the writing-day changes for every project.
      // Let the project views see that transaction on their first refresh.
      await refreshGlobalStreak()
      announceDataChange('projects')
    }
  } catch {
    // The next interval retries; temporary offline state is shown separately.
  } finally {
    writingDayRefreshInFlight = false
  }
}

onBeforeMount(() => window.addEventListener('keydown', handleSearchKey, true))
onMounted(() => {
  window.addEventListener('keydown', handleShortcut)
  if (props.cloudWorkspace) return
  void settingsApi.get().then((settings) => {
    developerAvailable.value = settings.capabilities.developer_mode_available === true
  })
  void refreshGlobalStreak()
  void refreshWritingDay()
  writingDayTimer = window.setInterval(() => { void refreshWritingDay() }, WRITING_DAY_CHECK_INTERVAL_MS)
  stopDataChanges = onDataChange((scope) => {
    if (scope === 'projects' || scope === 'game') void refreshGlobalStreak()
  })
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleSearchKey, true)
  window.removeEventListener('keydown', handleShortcut)
  if (writingDayTimer !== undefined) window.clearInterval(writingDayTimer)
  sidebarAnimationToken += 1
  if (sidebarAnimationFrame !== undefined) window.cancelAnimationFrame(sidebarAnimationFrame)
  sidebarAnimationFrame = undefined
  appShell.value?.style.removeProperty('grid-template-columns')
  stopDataChanges?.()
})

const themeLabel = computed(() => {
  const labels: Record<ThemePreference, string> = {
    system: t('Системная тема'),
    light: t('Светлая тема'),
    dark: t('Тёмная тема'),
  }
  return labels[theme.preference]
})

async function selectTheme(event: Event): Promise<void> {
  if (savingPreference.value) return
  const select = event.currentTarget as HTMLSelectElement
  const requestedTheme = select.value
  if (!isThemePreference(requestedTheme) || requestedTheme === theme.preference) return

  savingPreference.value = true
  preferenceError.value = null
  try {
    if (props.cloudWorkspace) {
      if (cloudSettings) await cloudSettings.update({frontend_theme:requestedTheme})
      else theme.setPreference(requestedTheme)
      return
    }
    const settings = await settingsApi.update({ frontend_theme: requestedTheme })
    theme.setPreference(
      isThemePreference(settings.values.frontend_theme)
        ? settings.values.frontend_theme
        : requestedTheme,
    )
  } catch (error) {
    select.value = theme.preference
    preferenceError.value = t(apiErrorMessage(error))
  } finally {
    savingPreference.value = false
  }
}

async function selectLanguage(event: Event): Promise<void> {
  if (savingPreference.value) return
  const select = event.currentTarget as HTMLSelectElement
  const requestedLanguage = select.value as SupportedLanguage
  if (!isSupportedLanguage(requestedLanguage) || requestedLanguage === locale.language) return

  savingPreference.value = true
  preferenceError.value = null
  try {
    if (props.cloudWorkspace) {
      if (cloudSettings) await cloudSettings.update({language:requestedLanguage})
      else await locale.setLanguage(requestedLanguage)
      return
    }
    const settings = await settingsApi.update({ language: requestedLanguage })
    await locale.setLanguage(
      isSupportedLanguage(settings.values.language)
        ? settings.values.language
        : requestedLanguage,
    )
  } catch (error) {
    select.value = locale.language
    preferenceError.value = t(apiErrorMessage(error))
  } finally {
    savingPreference.value = false
  }
}

watchEffect(() => {
  if (props.cloudWorkspace) return
  const sourceTitle = typeof route.meta.title === 'string' ? route.meta.title : ''
  document.title = sourceTitle ? `${t(sourceTitle)} · worta` : 'worta'
})
</script>

<template>
  <a v-if="!locked" class="skip-link" href="#main-content">{{ t('Перейти к содержимому') }}</a>

  <div ref="appShell" class="app-shell" :class="{ 'app-shell--bottom': bottomNavigation, 'app-shell--sidebar-collapsed': sidebarCollapsed, 'app-shell--cloud': cloudWorkspace, 'app-shell--locked': locked }">
    <aside v-if="!locked" class="sidebar" :aria-label="t('Основная навигация')">
      <div class="sidebar-header">
        <RouterLink class="brand" :to="cloudWorkspace ? '/cloud' : '/projects'" :aria-label="`worta · ${t('Проекты')}`" @click.capture="cloudNavigation($event, '/cloud')">
          <img class="brand-mark" :src="appIcon" alt="" />
          <span>
            <strong>worta</strong>
            <small>{{ t('Пространство писателя') }}</small>
          </span>
        </RouterLink>
        <button
          class="sidebar-toggle"
          type="button"
          :aria-label="sidebarToggleLabel"
          :title="sidebarToggleLabel"
          :aria-expanded="!sidebarCollapsed"
          aria-controls="primary-navigation"
          @click="toggleSidebar"
        >
          <IonIcon
            :icon="sidebarCollapsed ? chevronForwardOutline : chevronBackOutline"
            aria-hidden="true"
          />
        </button>
      </div>

      <button v-if="canSearch" class="sidebar-search" type="button" aria-haspopup="dialog"
        :aria-label="t('Глобальный поиск')" :title="t('Глобальный поиск') + ' (Ctrl/⌘ + Shift + F)'"
        aria-keyshortcuts="Control+Shift+F Meta+Shift+F" @click="searchOpen = true">
        <IonIcon :icon="searchOutline" aria-hidden="true" />
        <span>{{ t('Поиск') }}</span>
        <span class="search-hint">⇧ {{ searchModifier }} F</span>
      </button>

      <button v-if="sidebarStreak" type="button" class="sidebar-streak-button"
        aria-haspopup="dialog" @click="showStreak = true">
        <StreakBadge
          class="sidebar-global-streak"
          :length="sidebarStreak.length"
          :max-length="sidebarStreak.max_length"
          :status="sidebarStreak.status"
          scope="global"
          :compact="sidebarCollapsed"
          show-max
        />
      </button>

      <nav id="primary-navigation" class="primary-navigation" :aria-label="t('Разделы приложения')">
        <RouterLink
          v-for="item in navigationItems"
          :key="item.to"
          class="navigation-link"
          :to="item.to"
          :active-class="cloudWorkspace ? 'cloud-navigation-link' : undefined"
          :exact-active-class="cloudWorkspace ? 'cloud-navigation-link-current' : undefined"
          :aria-current-value="cloudWorkspace && activeCloudPath !== item.to ? 'false' : 'page'"
          :class="{ 'router-link-active': cloudWorkspace && activeCloudPath === item.to }"
          :aria-label="t(item.label)"
          :title="sidebarCollapsed ? t(item.label) : undefined"
          @click.capture="cloudNavigation($event, item.home)"
          @click="returnToSectionHome($event, item.home)"
        >
          <IonIcon :icon="item.icon" aria-hidden="true" />
          <span>{{ t(item.label) }}</span>
        </RouterLink>
      </nav>

      <div class="sidebar-controls">
        <button
          v-if="developerAvailable"
          class="nf-button nf-button--quiet"
          type="button"
          @click="developerDialogOpen = true"
        >
          <IonIcon :icon="codeSlashOutline" aria-hidden="true" />
          {{ t('Режим разработчика') }}
        </button>
        <AppearanceControls :saving-preference="savingPreference" :preference-error="preferenceError"
          :theme-label="themeLabel" @language="selectLanguage" @theme="selectTheme" />
      </div>
    </aside>

    <div
      v-if="startupError"
      class="network-banner network-banner--error"
      role="alert"
    >
      <IonIcon :icon="cloudOfflineOutline" aria-hidden="true" />
      {{ t('Не удалось запустить приложение. Попробуйте повторить запуск.') }}
    </div>
    <div
      v-else-if="!online && !locked"
      class="network-banner"
      role="status"
      aria-live="polite"
    >
      <IonIcon :icon="cloudOfflineOutline" aria-hidden="true" />
      {{ t('Нет сети. Изменения станут доступны после восстановления подключения.') }}
    </div>

    <main
      id="main-content"
      class="app-main"
      :class="{ 'app-main--with-banner': hasBanner }"
      tabindex="-1"
    >
      <CloudSettings v-if="cloudWorkspace && !locked && route.query.section === 'settings'">
        <template #account><slot name="account" /></template>
      </CloudSettings>
      <div v-if="cloudWorkspace" v-show="locked || route.query.section !== 'settings'"><slot /></div>
      <slot v-else><IonRouterOutlet :key="routerOutletKey" /></slot>
    </main>

    <nav v-if="!locked" class="mobile-navigation" :class="{ 'with-search': canSearch }" :aria-label="t('Основная навигация')">
      <button v-if="canSearch" class="mobile-navigation-link mobile-search" type="button" aria-haspopup="dialog"
        :aria-label="t('Глобальный поиск')" @click="searchOpen = true">
        <IonIcon :icon="searchOutline" aria-hidden="true" />
        <span>{{ t('Поиск') }}</span>
      </button>
      <RouterLink
        v-for="item in navigationItems"
        :key="item.to"
        class="mobile-navigation-link"
        :to="item.to"
        :active-class="cloudWorkspace ? 'cloud-navigation-link' : undefined"
        :exact-active-class="cloudWorkspace ? 'cloud-navigation-link-current' : undefined"
        :aria-current-value="cloudWorkspace && activeCloudPath !== item.to ? 'false' : 'page'"
        :class="{ 'router-link-active': cloudWorkspace && activeCloudPath === item.to }"
        :aria-label="t(item.label)"
        @click.capture="cloudNavigation($event, item.home)"
      >
        <IonIcon :icon="item.icon" aria-hidden="true" />
        <span>{{ t(item.mobileLabel) }}</span>
      </RouterLink>
    </nav>
    <button v-if="showQuickNote" class="nf-button quick-note-button" type="button" aria-haspopup="dialog"
      aria-keyshortcuts="Control+Alt+N Meta+Alt+N" :title="t('Быстрая заметка') + ' (' + quickNoteShortcut + ')'"
      @click="quickNoteOpen = true">
      <IonIcon :icon="createOutline" aria-hidden="true" />
      {{ t('Быстрая заметка') }}
      <kbd aria-hidden="true">{{ quickNoteShortcut }}</kbd>
    </button>
    <QuickNoteCapture v-if="quickNotes && quickNoteOpen" :repository="quickNotes" @close="quickNoteOpen = false" />
    <GlobalSearch v-if="canSearch && searchOpen" :load="loadSearch" :open-result="openResult"
      :loading="searchLoading" :offline="cloudWorkspace && !online" @close="searchOpen = false" />
    <GlobalStreakDialog v-if="sidebarStreak && showStreak" :streak="sidebarStreak"
      :load-streak="cloudWorkspace ? loadCloudStreak : projectsApi.globalStreak" @close="showStreak = false" />
    <DeveloperModeDialog
      v-if="!cloudWorkspace"
      :open="developerDialogOpen"
      @close="developerDialogOpen = false"
      @updated="publishDeveloperState"
    />
  </div>
</template>

<style scoped>
@media (min-width: 62rem) {
  .app-shell--cloud.app-shell--sidebar-collapsed { grid-template-columns: var(--nf-sidebar-width) minmax(0, 1fr); }
}
.app-shell--cloud .app-main { overflow: auto; }
.app-shell--locked { display: block; }
.app-shell--locked .app-main { height: 100dvh; }
.app-shell--bottom .mobile-navigation.with-search { grid-template-columns: repeat(8, minmax(0, 1fr)); }
.quick-note-button {
  position: fixed;
  z-index: 25;
  right: max(var(--nf-space-5), env(safe-area-inset-right));
  bottom: calc(var(--nf-space-5) + env(safe-area-inset-bottom));
  min-height: 3.25rem;
  max-width: calc(100vw - 2 * var(--nf-space-5));
  border-radius: var(--nf-radius-pill);
  box-shadow: 0 4px 18px rgb(11 19 41 / 22%);
}
.quick-note-button ion-icon { flex: none; font-size: 1.3rem; }
.quick-note-button kbd { padding: .2rem .4rem; border: 1px solid rgb(255 255 255 / 45%); border-radius: .4rem; font: 600 .75rem var(--nf-font-sans); }
.app-shell--bottom .quick-note-button { bottom: calc(4rem + var(--nf-space-4) + env(safe-area-inset-bottom)); }
@media (max-width: 40rem), (pointer: coarse) {
  .quick-note-button kbd { display: none; }
}
.mobile-search, .sidebar-search { border: none; background: transparent; cursor: pointer; }
.mobile-search { padding: 0; }
.sidebar { overflow-y: auto; }
.sidebar-search {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--nf-space-3);
  padding: .8rem;
  margin-top: var(--nf-space-4);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-muted);
  color: var(--nf-color-text-muted);
  font-weight: 650;
}
.sidebar-search ion-icon { flex: none; font-size: 1.25rem; }
.sidebar-search:hover { background: var(--nf-color-primary-soft); color: var(--nf-color-primary); }
.app-shell--sidebar-collapsed .sidebar-search span { display: none; }
.search-hint { margin-left: auto; font-size: .75rem; white-space: nowrap; }
.sidebar-search + .primary-navigation { margin-top: var(--nf-space-3); }
@media (max-width: 35rem) {
  .mobile-navigation.with-search { padding-inline: max(.25rem, env(safe-area-inset-left)) max(.25rem, env(safe-area-inset-right)); }
  .mobile-navigation.with-search :deep(.mobile-navigation-link > span) {
    max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
}
.sidebar-streak-button {
  display: block;
  margin-top: var(--nf-space-4);
  padding: 0;
  border: none;
  border-radius: var(--nf-radius-md);
  background: transparent;
  text-align: start;
  font: inherit;
  cursor: pointer;
}
.sidebar-streak-button:hover :deep(.sidebar-global-streak) { border-color: var(--nf-color-accent); }
:deep(.sidebar-global-streak) {
  width: 100%;
  border-radius: var(--nf-radius-md);
}

:deep(.sidebar-global-streak.streak-badge--compact) {
  display: grid;
  min-width: 0;
  padding-inline: var(--nf-space-1);
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto;
  justify-items: center;
  align-items: center;
}

:deep(.sidebar-global-streak.streak-badge--compact .streak-badge__copy) {
  grid-column: 1;
  min-width: 0;
  justify-content: center;
  flex-wrap: wrap;
  text-align: center;
}

:deep(.sidebar-global-streak.streak-badge--compact .streak-badge__art) {
  grid-column: 1;
  grid-row: auto;
}
</style>
