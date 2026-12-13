<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { syncOutline, warningOutline } from 'ionicons/icons'

import { presentStatus } from '@/diagnostics/presentation'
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

const accountUsername = ref('')
const accountPassword = ref('')
const encryptionPassword = ref('')
const encryptionPasswordConfirmation = ref('')
const unlockPassword = ref('')
const recoveryKey = ref<Uint8Array | null>(null)
const localError = ref<string | null>(null)
const selectedProjects = ref<string[]>([])
const signedIn = computed(() => cloud.authenticated && cloud.hasProvisionedKey && cloud.status !== 'key_locked')
const statusTitle = computed(() => presentStatus('session', cloud.synchronizing ? 'syncing' : cloud.status).title)
const running = computed(() => cloud.busy || cloud.synchronizing || cloud.status === 'syncing')
const importNames = ref<Record<string, string>>({})

function metadataNeedsChoice(projectId: string): boolean {
  return ['local_differs_from_authenticated', 'genesis_conflict', 'metadata_conflict']
    .includes(cloud.metadataAuthority[projectId]?.state ?? '')
}

const conflictProjects = computed(() => cloud.projects.filter(({ projectId }) =>
  metadataNeedsChoice(projectId)
  || cloud.structuralAuthority[projectId]?.state === 'conflict'
  || cloud.documentAuthority[projectId]?.owners.some(owner => owner.state === 'conflict')
  || cloud.noteConflicts[projectId]?.length
  || cloud.mapAuthority[projectId]?.owners.some(owner => owner.state === 'conflict')
  || cloud.progressAuthority[projectId]?.owners.some(owner => owner.state === 'conflict'),
))
const hasConflicts = computed(() =>
  cloud.catalogAuthority?.state === 'conflict'
  || cloud.gameAuthority?.owners.some(owner => owner.state === 'conflict')
  || conflictProjects.value.length > 0,
)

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
  selectedProjects.value = []
  importNames.value = {}
}

async function signIn(): Promise<void> {
  if (cloud.busy) return
  localError.value = null
  clearProjectConfirmations()
  try {
    await cloud.login(accountUsername.value, accountPassword.value)
  } catch {
    // The store presents the redacted sign-in error and keeps the form open.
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

async function synchronize(): Promise<void> {
  localError.value = null
  await cloud.synchronizeCloud(selectedProjects.value, { ...importNames.value })
  const local = new Set(cloud.projects.filter(project => project.status === 'local_only').map(project => project.projectId))
  selectedProjects.value = selectedProjects.value.filter(id => local.has(id))
}

onBeforeUnmount(() => {
  cancelProvisioning()
  clearProjectConfirmations()
})
</script>

<template>
  <section class="settings-card cloud-sync-card" aria-labelledby="cloud-sync-title">
    <h2 id="cloud-sync-title">{{ t('Облачная синхронизация') }}</h2>
    <p v-if="cloud.authenticated" class="cloud-sync-card__account"><strong>{{ cloud.username }}</strong></p>
    <p class="cloud-sync-card__status" :data-status="cloud.status" role="status">{{ t(statusTitle) }}</p>
    <p v-if="cloud.errorMessage && (!signedIn || !running)" class="cloud-sync-card__error" role="alert">{{ t(cloud.errorMessage) }}</p>
    <p v-if="localError" class="cloud-sync-card__error" role="alert">{{ localError }}</p>

    <form v-if="cloud.status === 'logged_out'" class="cloud-sync-card__form" @submit.prevent="signIn">
      <label>
        <span>{{ t('Имя пользователя') }}</span>
        <input v-model="accountUsername" autocomplete="username" required />
      </label>
      <label>
        <span>{{ t('Пароль аккаунта') }}</span>
        <input v-model="accountPassword" type="password" autocomplete="current-password" required />
      </label>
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
        <input v-model="encryptionPassword" type="password" autocomplete="new-password" required />
      </label>
      <label>
        <span>{{ t('Повторите пароль шифрования') }}</span>
        <input v-model="encryptionPasswordConfirmation" type="password" autocomplete="new-password" required />
      </label>
      <button class="nf-button" type="submit" :disabled="cloud.busy">
        <IonSpinner v-if="cloud.busy" name="crescent" aria-hidden="true" />
        {{ cloud.busy ? t('Готовим ключи…') : t('Создать ключ восстановления') }}
      </button>
    </form>

    <div v-else-if="hasPendingOnboarding" class="cloud-sync-card__recovery" role="region" :aria-label="t('ключ восстановления')">
      <p class="cloud-sync-card__warning">
        <IonIcon :icon="warningOutline" aria-hidden="true" />
        {{ t('Сохраните этот ключ восстановления самостоятельно до продолжения. Он не сохраняется приложением и не передаётся серверу.') }}
      </p>
      <output class="cloud-sync-card__recovery-key">{{ recoveryKeyText }}</output>
      <p>{{ t('Восстановление доступа через ключ восстановления пока не реализовано. Не удаляйте его и не рассчитывайте на автоматическое восстановление.') }}</p>
      <div class="cloud-sync-card__actions">
        <button class="nf-button" type="button" :disabled="cloud.busy" @click="confirmRecoveryKey">{{ t('Я сохранил(а) ключ восстановления') }}</button>
        <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="reconcileProvisioning">{{ t('Проверить статус на сервере') }}</button>
        <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="cancelProvisioning">{{ t('Отменить настройку') }}</button>
      </div>
    </div>

    <form v-else-if="cloud.status === 'key_locked'" class="cloud-sync-card__form" @submit.prevent="unlock">
      <label>
        <span>{{ t('Пароль шифрования') }}</span>
        <input v-model="unlockPassword" type="password" autocomplete="current-password" required />
      </label>
      <div class="cloud-sync-card__actions">
        <button class="nf-button" type="submit" :disabled="cloud.busy">
          <IonSpinner v-if="cloud.busy" name="crescent" aria-hidden="true" />
          {{ cloud.busy ? t('Разблокируем…') : t('Разблокировать') }}
        </button>
        <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
      </div>
    </form>

    <template v-else-if="signedIn">
      <label v-for="project in cloud.projects.filter(item => item.status === 'local_only')" :key="project.projectId" class="cloud-sync-card__selection">
        <input v-model="selectedProjects" type="checkbox" :value="project.projectId" :disabled="running" />
        {{ t('Отправить проект в облако') }} · {{ project.name }}
      </label>
      <div class="cloud-sync-card__actions">
        <button class="nf-button" type="button" :disabled="running" @click="synchronize">
          <IonSpinner v-if="running" name="crescent" aria-hidden="true" />
          <IonIcon v-else :icon="syncOutline" aria-hidden="true" />
          {{ t('Синхронизировать с облаком') }}
        </button>
      </div>

      <details v-if="cloud.projects.some(project => project.status === 'import_available' || project.status === 'paused')">
        <summary>{{ t('Проекты') }}</summary>
        <article v-for="project in cloud.projects.filter(item => item.status === 'import_available' || item.status === 'paused')" :key="project.projectId" class="cloud-project">
          <strong>{{ project.name ?? t('Облачный проект без названия на этом устройстве') }}</strong>
          <label v-if="project.status === 'import_available'" class="cloud-sync-card__inline-form">
            {{ t('Название для проекта без облачных настроек') }}
            <input v-model="importNames[project.projectId]" :disabled="running" />
          </label>
          <label v-else>
            <input v-model="selectedProjects" type="checkbox" :value="project.projectId" :disabled="running" />
            {{ t('Возобновить') }}
          </label>
        </article>
      </details>

      <details v-if="hasConflicts">
        <summary>{{ t('Есть конфликт изменений') }}</summary>
        <AccountCatalogAuthorityPanel v-if="cloud.catalogAuthority?.state === 'conflict'" resolution-only />
        <GameAuthorityPanel v-if="cloud.gameAuthority?.owners.some(owner => owner.state === 'conflict')" resolution-only />
        <article v-for="project in conflictProjects" :key="project.projectId" class="cloud-project">
          <strong>{{ project.name }}</strong>
          <ProjectMetadataAuthorityPanel v-if="metadataNeedsChoice(project.projectId)" :project-id="project.projectId" resolution-only />
          <StageStructuralAuthorityPanel v-if="cloud.structuralAuthority[project.projectId]?.state === 'conflict'" :project-id="project.projectId" resolution-only />
          <DocumentAuthorityPanel v-if="cloud.documentAuthority[project.projectId]?.owners.some(owner => owner.state === 'conflict')" :project-id="project.projectId" resolution-only />
          <ContentNoteAuthorityPanel v-if="cloud.noteConflicts[project.projectId]?.length" :project-id="project.projectId" resolution-only />
          <MapAuthorityPanel v-if="cloud.mapAuthority[project.projectId]?.owners.some(owner => owner.state === 'conflict')" :project-id="project.projectId" resolution-only />
          <ProgressAuthorityPanel v-if="cloud.progressAuthority[project.projectId]?.owners.some(owner => owner.state === 'conflict')" :project-id="project.projectId" resolution-only />
        </article>
      </details>

      <details>
        <summary>{{ t('Дополнительно') }}</summary>
        <div class="cloud-sync-card__actions">
          <button class="nf-button nf-button--secondary" type="button" :disabled="running" @click="lock">{{ t('Заблокировать ключ') }}</button>
          <button class="nf-button nf-button--secondary" type="button" :disabled="running" @click="logout">{{ t('Выйти из аккаунта') }}</button>
        </div>
      </details>
    </template>
    <div v-else-if="cloud.authenticated" class="cloud-sync-card__actions">
      <button class="nf-button nf-button--secondary" type="button" :disabled="cloud.busy" @click="logout">{{ t('Выйти из аккаунта') }}</button>
    </div>

  </section>
</template>

<style scoped>
.cloud-sync-card, .cloud-project { display: grid; gap: var(--nf-space-3); }
.cloud-sync-card h2, .cloud-sync-card p { margin: 0; }
.cloud-sync-card__status { color: var(--nf-color-text-muted); }
.cloud-sync-card__warning { color: var(--nf-color-warning, #9a6500); }
.cloud-sync-card__form, .cloud-sync-card__inline-form { display: grid; gap: var(--nf-space-3); max-width: 34rem; }
.cloud-sync-card__form label, .cloud-sync-card__inline-form label { display: grid; gap: var(--nf-space-2); }
.cloud-sync-card__form input, .cloud-sync-card__inline-form input { width: 100%; }
.cloud-sync-card__actions { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); align-items: center; }
.cloud-sync-card__selection { display: flex; align-items: center; gap: var(--nf-space-2); }
.cloud-sync-card__error { color: var(--nf-color-danger, #b42318); }
.cloud-sync-card__recovery { display: grid; gap: var(--nf-space-3); }
.cloud-sync-card__recovery-key { overflow-wrap: anywhere; font-family: ui-monospace, monospace; }
.cloud-sync-card summary { cursor: pointer; }
.cloud-sync-card details[open] > summary { margin-bottom: var(--nf-space-2); }
</style>
