<script setup lang="ts">
import CloudProjectList from './CloudProjectList.vue'
import AdminPanelButton from './AdminPanelButton.vue'
import CloudAccountActions from './CloudAccountActions.vue'
import RecoveryKeyConfirmation from './RecoveryKeyConfirmation.vue'
import { gameStep, syncActivity } from '@/cloud/syncActivity'
import { computed, onBeforeUnmount, ref } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { cloudOutline, lockClosedOutline, syncOutline, warningOutline } from 'ionicons/icons'

import { MetadataImportContinuationError } from '@/cloud/projectMetadataMigrationRuntime'
import FriendlyStatus from './FriendlyStatus.vue'
import AccountCatalogAuthorityPanel from './AccountCatalogAuthorityPanel.vue'
import ContentNoteAuthorityPanel from './ContentNoteAuthorityPanel.vue'
import MapAuthorityPanel from './MapAuthorityPanel.vue'
import DocumentAuthorityPanel from './DocumentAuthorityPanel.vue'
import ProgressAuthorityPanel from './ProgressAuthorityPanel.vue'
import GameAuthorityPanel from './GameAuthorityPanel.vue'
import StageStructuralAuthorityPanel from './StageStructuralAuthorityPanel.vue'
import ProjectMetadataAuthorityPanel from './ProjectMetadataAuthorityPanel.vue'

import { encodeBase64Url } from '@/api/base64url'
import {
  useCloudSessionStore,
} from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'

const cloud = useCloudSessionStore()
const locale = useLocaleStore()
const t = locale.translate

const remember = ref(false)
const running = computed(() => cloud.syncingAll || cloud.status === 'syncing')
const noteDecisions = computed(() => cloud.projects.filter(project =>
  project.origin === 'local' && !['paused', 'local_only'].includes(project.status)
  && cloud.noteConflicts[project.projectId]?.length))
const currentProject = computed(() => {
  if (!cloud.syncingAll || !cloud.syncProgress.project) return ''
  return cloud.syncProgress.projectName || t('Проект')
})
const activity = computed(() => {
  if (cloud.syncingAll && cloud.syncProgress.phase !== 'Подтверждение') return t(cloud.syncProgress.phase)
  const resource = syncActivity.value.stage.split('_')[1]
  const labels: Record<string, string> = { notes: 'Заметки', content: 'Заметки', metadata: 'Параметры проекта',
    structure: 'Этапы', catalog: 'Список проектов', maps: 'Карты', game: 'Синхронизация игрового прогресса',
    progress: 'Прогресс', documents: 'Тексты' }
  return t(labels[resource ?? ''] ?? (cloud.syncingAll ? cloud.syncProgress.phase : 'Синхронизация'))
})
const accountUsername = ref('')
const accountPassword = ref('')
const encryptionPassword = ref('')
const encryptionPasswordConfirmation = ref('')
const unlockPassword = ref('')
const recoveryKey = ref<Uint8Array | null>(null)
const localError = ref<string | null>(null)
const pendingImportProjectId = ref<string | null>(null)
const importProjectName = ref('')

const recoveryKeyText = computed(() => recoveryKey.value === null ? '' : encodeBase64Url(recoveryKey.value))
const hasPendingOnboarding = computed(() => recoveryKey.value !== null)


function clearRecoveryKey(): void {
  recoveryKey.value?.fill(0)
  recoveryKey.value = null
}

function clearProvisioningInputs(): void {
  encryptionPassword.value = ''
  encryptionPasswordConfirmation.value = ''
}

function clearProjectConfirmations(): void {
  pendingImportProjectId.value = null
  importProjectName.value = ''
}

async function signIn(): Promise<void> {
  if (cloud.busy) return
  localError.value = null
  clearProjectConfirmations()
  try {
    await cloud.login(accountUsername.value, accountPassword.value, remember.value)
    remember.value = false
  } catch (error) {
    if (error instanceof Error && error.message === 'session_storage_unavailable') {
      localError.value = t('Не удалось сохранить вход в worta. Снимите флажок и войдите снова.')
    }
  } finally {
    accountPassword.value = ''
  }
}

async function prepareProvisioning(): Promise<void> {
  if (cloud.busy) return
  localError.value = null
  if (encryptionPassword.value.length === 0) {
    localError.value = t('Введите отдельный пароль шифрования.')
    return
  }
  if (encryptionPassword.value !== encryptionPasswordConfirmation.value) {
    localError.value = t('Пароли шифрования не совпадают.')
    return
  }
  try {
    recoveryKey.value = await cloud.prepareProvisioning(encryptionPassword.value)
  } finally {
    clearProvisioningInputs()
  }
}

async function confirmRecoveryKey(): Promise<void> {
  if (cloud.busy || !hasPendingOnboarding.value) return
  localError.value = null
  try {
    await cloud.submitProvisioning()
    clearRecoveryKey()
  } catch {
    // The retained immutable wrapper set and display copy allow a safe retry.
  }
}

async function reconcileProvisioning(): Promise<void> {
  if (cloud.busy || !hasPendingOnboarding.value) return
  try {
    if (await cloud.reconcileProvisioning()) clearRecoveryKey()
  } catch {
    // Store state provides a redacted error; never render request or key data.
  }
}

function cancelProvisioning(): void {
  cloud.cancelProvisioning()
  clearRecoveryKey()
  clearProvisioningInputs()
  localError.value = null
}

async function unlock(): Promise<void> {
  if (cloud.busy || unlockPassword.value.length === 0) return
  try {
    await cloud.unlock(unlockPassword.value)
  } catch {
    // The safe store status supplies the user-facing outcome.
  } finally {
    unlockPassword.value = ''
  }
}

async function lock(): Promise<void> {
  clearProjectConfirmations()
  try {
    await cloud.lock()
  } catch {
    // Lock failure remains redacted; do not expose runtime details.
  } finally {
    unlockPassword.value = ''
  }
}

async function logout(): Promise<void> {
  cancelProvisioning()
  clearProjectConfirmations()
  try {
    await cloud.logout()
  } catch {
    // logout() already invalidates visible state in its finally branch.
  } finally {
    accountPassword.value = ''
    unlockPassword.value = ''
  }
}

async function retry(): Promise<void> {
  try {
    await cloud.syncAll()
  } catch {
    // The store reports only a redacted retryable state.
  }
}

function requestImport(projectId: string): void {
  pendingImportProjectId.value = projectId
  importProjectName.value = ''
  localError.value = null
}

async function confirmImport(projectId: string): Promise<void> {
  if (pendingImportProjectId.value !== projectId || cloud.busy) return
  pendingImportProjectId.value = null
  try {
    await cloud.importProject(projectId, importProjectName.value)
    importProjectName.value = ''
  } catch (error) {
    if (error instanceof MetadataImportContinuationError) localError.value = t('Проверенные страницы сохранены. Повторите импорт, чтобы продолжить чтение истории.')
    else if (error instanceof Error && error.message === 'metadata_import_resource_limit') localError.value = t('Не удалось обработать всю историю проекта. Проверенная часть сохранена. Экспортируйте журнал для проверки.')
    else localError.value = t('Не удалось завершить согласование. Проверьте состояние и безопасно повторите действие.')
  }
}

async function resumeProject(projectId: string): Promise<void> {
  try {
    await cloud.resumeProject(projectId)
  } catch {
    // Existing token, event IDs and durable progress remain unchanged.
  }
}

async function refreshProjects(): Promise<void> {
  try {
    await cloud.refreshProjects()
  } catch {
    // The owner renders only the redacted failure state.
  }
}

onBeforeUnmount(() => {
  cancelProvisioning()
  clearProjectConfirmations()
})
</script>

<template>
  <section class="settings-card cloud-sync-card" aria-labelledby="cloud-sync-title">
    <div class="settings-card__heading">
      <h2 id="cloud-sync-title">{{ t('Зашифрованное рабочее пространство') }}</h2>
    </div>

    <div class="cloud-sync-card__status" :data-status="cloud.status" role="status">
      <IonIcon :icon="cloud.status === 'key_locked' ? lockClosedOutline : cloudOutline" aria-hidden="true" />
      <div v-if="running" class="exchange" data-testid="sync-progress">
        <strong v-if="currentProject">{{ currentProject }} · {{ cloud.syncProgress.project }}/{{ cloud.syncProgress.count }}</strong>
        <span>{{ activity }}<template v-if="syncActivity.stage==='upload_game' && gameStep.total"> · {{ gameStep.done }}/{{ gameStep.total }}</template></span>
        <progress :aria-label="t('Синхронизация')" :max="cloud.syncProgress.total || 1"
          :value="cloud.syncingAll && cloud.syncProgress.total ? cloud.syncProgress.step : undefined" />
      </div>
      <strong v-else-if="cloud.incompleteSync && cloud.failedPhase && cloud.status === 'retryable_error'" class="cloud-sync-card__error" role="alert">
        {{ t(cloud.failedPhase) }} · {{ t('Не удалось завершить действие') }}
      </strong>
      <strong v-else-if="cloud.status === 'completed'">{{ t('Обмен изменениями завершён') }}</strong>
      <FriendlyStatus simple v-else domain="session" :code="cloud.status" subsystem="sync" />
    </div>

    <p v-if="cloud.authenticated" class="cloud-sync-card__account">
      {{ t('Подключён аккаунт') }}: <strong>{{ cloud.username }}</strong>
    </p>
    <AdminPanelButton v-if="cloud.authenticated && cloud.canAdminister" />
    <p v-if="cloud.errorMessage && !(cloud.failedPhase && cloud.status === 'retryable_error')" class="cloud-sync-card__error" role="alert">{{ t(cloud.errorMessage) }}</p>
    <p v-if="localError" class="cloud-sync-card__error" role="alert">{{ localError }}</p>

    <form v-if="cloud.status === 'logged_out'" class="cloud-sync-card__form" @submit.prevent="signIn">
      <label>
        <span>{{ t('Имя пользователя или e-mail') }}</span>
        <input v-model="accountUsername" autocomplete="off" required />
      </label>
      <label>
        <span>{{ t('Пароль аккаунта') }}</span>
        <input v-model="accountPassword" type="password" autocomplete="off" required />
      </label>
      <label class="remember"><input v-model="remember" type="checkbox" /> {{ t('Запомнить меня') }}</label>
      <button class="nf-button" type="submit" :disabled="cloud.busy">
        <IonSpinner v-if="cloud.busy" name="crescent" aria-hidden="true" />
        {{ cloud.busy ? t('Входим…') : t('Войти в облачный аккаунт') }}
      </button>
    </form>

    <form v-else-if="cloud.status === 'provisioning' && !hasPendingOnboarding" class="cloud-sync-card__form" @submit.prevent="prepareProvisioning">
      <p class="cloud-sync-card__warning">
        <IonIcon :icon="warningOutline" aria-hidden="true" />
        {{ t('Пароль шифрования не отправляется на сервер. Если потерять и его, и ключ восстановления, доступ к зашифрованным данным будет утрачен.') }}
      </p>
      <label>
        <span>{{ t('Новый пароль шифрования') }}</span>
        <input v-model="encryptionPassword" type="password" autocomplete="off" required />
      </label>
      <label>
        <span>{{ t('Повторите пароль шифрования') }}</span>
        <input v-model="encryptionPasswordConfirmation" type="password" autocomplete="off" required />
      </label>
      <button class="nf-button" type="submit" :disabled="cloud.busy">
        <IonSpinner v-if="cloud.busy" name="crescent" aria-hidden="true" />
        {{ cloud.busy ? t('Готовим ключи…') : t('Создать ключ восстановления') }}
      </button>
    </form>

    <RecoveryKeyConfirmation v-else-if="hasPendingOnboarding" :recovery-key-text="recoveryKeyText"
      :busy="cloud.busy" @confirm="confirmRecoveryKey">
      <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="reconcileProvisioning">{{ t('Проверить статус на сервере') }}</button>
      <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="cancelProvisioning">{{ t('Отменить настройку') }}</button>
    </RecoveryKeyConfirmation>

    <form v-else-if="cloud.status === 'key_locked'" class="cloud-sync-card__form" @submit.prevent="unlock">
      <label>
        <span>{{ t('Пароль шифрования') }}</span>
        <input v-model="unlockPassword" type="password" autocomplete="off" required />
      </label>
      <div class="cloud-sync-card__actions">
        <button class="nf-button" type="submit" :disabled="cloud.busy">
          <IonSpinner v-if="cloud.busy" name="crescent" aria-hidden="true" />
          {{ cloud.busy ? t('Разблокируем…') : cloud.errorMessage ? t('Синхронизировать') : t('Разблокировать') }}
        </button>
        <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
      </div>
    </form>

    <template v-else-if="cloud.authenticated && cloud.hasProvisionedKey">
      <div v-if="cloud.preferenceState === 'conflict'" class="cloud-sync-card__actions" role="alert">
        <p>{{ t('Настройки различаются. Выберите, какие значения использовать для совпадающих полей.') }}</p>
        <button type="button" class="nf-button nf-button--secondary" @click="cloud.syncPreferences('server')">{{ t('Загрузить настройки сервера') }}</button>
        <button type="button" class="nf-button" @click="cloud.syncPreferences('local')">{{ t('Использовать настройки этого устройства') }}</button>
      </div>
      <div v-else-if="cloud.preferenceState === 'error'" class="cloud-sync-card__actions" role="alert">
        <p>{{ t('Не удалось синхронизировать настройки. Локальные изменения сохранены.') }}</p>
      </div>
      <CloudAccountActions hide-refresh :busy="cloud.busy || cloud.syncingAll" @refresh="refreshProjects" @lock="lock" @logout="logout">
        <button v-if="!running" class="nf-button" type="button" :disabled="cloud.busy" @click="retry">
          <IonIcon :icon="syncOutline" aria-hidden="true" />
          {{ t('Синхронизировать') }}
        </button>
        <IonSpinner v-else-if="cloud.syncingAll || cloud.status === 'syncing'" name="crescent" :aria-label="t('Синхронизация')" />
      </CloudAccountActions>

      <template v-if="cloud.projectBootstrapEnabled && !running">
        <p v-for="project in noteDecisions" :key="project.projectId" class="cloud-sync-card__warning">
          <strong>{{ project.name || t('Проект') }}</strong> · {{ t('Сохранены разные версии заметки. Выберите версию, которую хотите использовать.') }}
        </p>
      </template>
      <CloudProjectList v-if="cloud.projectBootstrapEnabled" :projects="cloud.projects" :capacity="cloud.projectCapacity"
        :expanded-project-ids="noteDecisions.map(project => project.projectId)"
        :error="localError || (cloud.errorMessage && t(cloud.errorMessage))"
        @open="!cloud.busy && !cloud.registryRequests && cloud.status !== 'syncing' && refreshProjects()" @import="requestImport" @close="clearProjectConfirmations"
        :empty-message="t('Локальных и облачных проектов для подключения пока нет.')" v-slot="{ project }">
          <FriendlyStatus simple domain="project" :code="project.status" subsystem="projects" />
          <p v-if="project.status === 'local_only' && project.connectionAvailable" class="cloud-project__available">{{ t('Подключение доступно. Проект останется локальным, пока вы явно не подтвердите действие.') }}</p>
          <p v-if="project.reason">{{ t(project.reason) }}</p>

          <div v-if="project.status === 'import_available'" class="cloud-sync-card__actions">
            <button v-if="pendingImportProjectId !== project.projectId" class="nf-button" type="button" :disabled="cloud.busy" @click="requestImport(project.projectId)">{{ t('Импортировать на это устройство') }}</button>
            <form v-else class="cloud-sync-card__inline-form" @submit.prevent="confirmImport(project.projectId)">
              <label>
                <span>{{ t('Название для проекта без облачных настроек') }}</span>
                <input v-model="importProjectName" />
              </label>
              <p>{{ t('Проверенные настройки из облака зададут название и параметры проекта. Введите название только при отсутствии этих настроек.') }}</p>
              <p>{{ t('Это название используется только на этом устройстве. Будет создан новый минимальный локальный проект; совпадающий ID или локальное имя блокирует импорт, объединение и перезапись запрещены.') }}</p>
              <div class="cloud-sync-card__actions">
                <button class="nf-button" type="submit" :disabled="cloud.busy">{{ t('Подтвердить импорт') }}</button>
                <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="clearProjectConfirmations">{{ t('Отмена') }}</button>
              </div>
            </form>
          </div>

          <div v-else-if="['registering', 'preparing_initial_notes', 'uploading_initial_notes', 'completing_registration', 'pulling_remote_notes', 'remaining_work'].includes(project.status)" class="cloud-sync-card__actions">
            <button class="nf-button" type="button" :disabled="cloud.busy" @click="resumeProject(project.projectId)">{{ t('Безопасно продолжить') }}</button>
          </div>
          <template v-if="!running && project.status !== 'paused' && project.status !== 'local_only'">
            <ProgressAuthorityPanel v-if="cloud.progressAuthority[project.projectId]?.owners.some(o => o.state === 'conflict')" decisions-only :project-id="project.projectId" />
            <template v-if="project.origin !== 'remote'">
              <MapAuthorityPanel v-if="cloud.mapAuthority[project.projectId]?.owners.some(o => o.state === 'conflict')" decisions-only :project-id="project.projectId" />
              <DocumentAuthorityPanel v-if="cloud.documentAuthority[project.projectId]?.owners.some(o => o.state === 'conflict')" decisions-only :project-id="project.projectId" />
              <ContentNoteAuthorityPanel v-if="cloud.noteConflicts[project.projectId]?.length" decisions-only :project-id="project.projectId" />
              <StageStructuralAuthorityPanel v-if="cloud.structuralAuthority[project.projectId]?.entities?.some(e => e.conflict && e.tips.length)" decisions-only :project-id="project.projectId" />
              <ProjectMetadataAuthorityPanel v-if="['genesis_conflict', 'metadata_conflict', 'local_differs_from_authenticated'].includes(cloud.metadataAuthority[project.projectId]?.state ?? '')" decisions-only :project-id="project.projectId" />
            </template>
          </template>
      </CloudProjectList>
      <template v-if="!running && !cloud.busy">
        <AccountCatalogAuthorityPanel v-if="cloud.catalogAuthority?.entities?.some(e => e.conflict && e.tips.length)" decisions-only />
        <GameAuthorityPanel v-if="cloud.gameAuthority?.owners.some(o => o.state === 'conflict' && o.versions.length)" decisions-only />
      </template>
    </template>
    <div v-else-if="cloud.authenticated" class="cloud-sync-card__actions">
      <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
    </div>

    <ul v-if="cloud.blockedEvents.length" class="cloud-sync-card__blockers" aria-live="polite">
      <li v-for="blocker in cloud.blockedEventCodes" :key="blocker"><FriendlyStatus simple :code="blocker" subsystem="sync" /></li>
    </ul>
    <p v-if="cloud.blockedEvents.length" class="cloud-sync-card__warning">{{ t('Обмен изменениями приостановлен до устранения этих причин. Варианты не выбираются автоматически.') }}</p>
  </section>
</template>

<style scoped>
.exchange { flex: 1; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; font-variant-numeric: tabular-nums; }
.exchange strong { overflow-wrap: anywhere; color: var(--nf-color-text); }
.exchange progress { width: 100%; height: .75rem; accent-color: var(--nf-color-primary, #4563eb); }
.cloud-sync-card__form label.remember { display: flex; align-items: center; gap: .5rem; }
.cloud-sync-card__form .remember input { width: 1.15rem; height: 1.15rem; }
.cloud-sync-card { display: grid; gap: var(--nf-space-3); }
.cloud-sync-card__status, .cloud-sync-card__warning { display: flex; gap: var(--nf-space-2); align-items: flex-start; }
.cloud-sync-card__status p, .cloud-sync-card__warning, .cloud-sync-card__account, .cloud-project p { margin: 0; }
.cloud-sync-card__status { color: var(--nf-color-text-muted); }
.cloud-sync-card__status svg, .cloud-sync-card__warning svg { flex: 0 0 auto; margin-top: .15rem; }
.cloud-sync-card__warning { color: var(--nf-color-warning, #9a6500); line-height: 1.45; }
.cloud-sync-card__form, .cloud-sync-card__inline-form { display: grid; gap: var(--nf-space-3); max-width: 34rem; }
.cloud-sync-card__form label, .cloud-sync-card__inline-form label { display: grid; gap: var(--nf-space-1); color: var(--nf-color-text-muted); }
.cloud-sync-card__form input, .cloud-sync-card__inline-form input { width: 100%; }
.cloud-sync-card__actions { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); align-items: center; }
.cloud-sync-card__error { margin: 0; color: var(--nf-color-danger, #b42318); }
.cloud-project__available { color: var(--nf-color-text-muted); }
.cloud-sync-card__blockers { margin: 0; padding-left: 1.25rem; color: var(--nf-color-danger, #b42318); }
</style>
