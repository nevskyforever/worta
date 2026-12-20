<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import {
  checkmarkCircleOutline,
  closeOutline,
  globeOutline,
  lockClosedOutline,
  mailOutline,
  personAddOutline,
} from 'ionicons/icons'
import { adminApi, type AdminAccess, type RegistrationSettings, type ReservedUsername } from '@/api/admin'
import StorageLimitForm from './StorageLimitForm.vue'
import { storageCopy } from '@/content/cloudStorage'
import { useLocaleStore } from '@/stores/locale'
import { useAdminText } from './copy'

const props = defineProps<{ access: AdminAccess }>()
defineEmits<{ invite: [] }>()
const { t, number, errorText } = useAdminText()
const settings = ref<RegistrationSettings>()
const pendingMode = ref<RegistrationSettings['mode']>()
const seats = ref<number | ''>('')
const projects = ref(0)
const locale = useLocaleStore()
const storageQuota = ref<number>()
const storageError = ref('')
async function loadStorage() {
  if (props.access.admin_level < 2) return
  storageError.value = ''
  try {
    storageQuota.value = (await adminApi.storage()).quota_bytes
  } catch (reason) {
    storageError.value = errorText(reason)
  }
}
function saveStorage(bytes: number | null) {
  if (bytes === null || props.access.admin_level < 2) return
  void run(async () => {
    storageQuota.value = (await adminApi.saveStorage(bytes)).quota_bytes
  })
}
const previousLimit = ref<number>()
const reserved = ref<ReservedUsername[]>([])
const name = ref('')
const unreserve = ref('')
const modes = [
  { id: 'closed', help: 'closedHelp', icon: mailOutline },
  { id: 'approval', help: 'approvalHelp', icon: checkmarkCircleOutline },
  { id: 'open', help: 'openHelp', icon: globeOutline },
] as const
const busy = ref(false)
const failed = ref(false)
const error = ref('')
const notice = ref('')

async function run(operation: () => Promise<void>, initial = false) {
  if (busy.value) return
  busy.value = true
  error.value = notice.value = ''
  try {
    await operation()
    failed.value = false
    if (!initial) notice.value = t('saved')
  } catch (reason) {
    failed.value = initial
    error.value = errorText(reason)
  } finally {
    busy.value = false
  }
}
function load() {
  void loadStorage()
  void run(async () => {
    const [current, globalLimit, names] = await Promise.all([
      adminApi.registration(),
      adminApi.limits(),
      props.access.is_owner ? adminApi.reserved() : [],
    ])
    settings.value = current
    seats.value = current.max_users ?? ''
    projects.value = previousLimit.value = globalLimit.max_cloud_projects
    reserved.value = names
  }, true)
}
function chooseMode(mode: RegistrationSettings['mode']) {
  pendingMode.value = mode === settings.value?.mode ? undefined : mode
  notice.value = error.value = ''
}
function changeMode() {
  const mode = pendingMode.value
  if (!props.access.is_owner || !mode || mode === settings.value?.mode) return
  void run(async () => {
    const result = await adminApi.saveRegistration({ mode })
    settings.value = result
    pendingMode.value = undefined
    if (result.mode !== mode) throw new Error()
  })
}
function saveSeats() {
  void run(async () => {
    settings.value = await adminApi.saveRegistration({ max_users: seats.value === '' ? null : seats.value })
    seats.value = settings.value.max_users ?? ''
  })
}
function saveProjects() {
  void run(async () => {
    const value = await adminApi.saveLimits(projects.value)
    projects.value = previousLimit.value = value.max_cloud_projects
  })
}
function reserveName() {
  if (!props.access.is_owner || !name.value.trim()) return
  void run(async () => {
    const saved = await adminApi.addReserved(name.value.trim())
    reserved.value = [...reserved.value.filter((item) => item.username_normalized !== saved.username_normalized), saved]
    name.value = ''
  })
}
function releaseName() {
  if (!props.access.is_owner || !unreserve.value) return
  void run(async () => {
    await adminApi.removeReserved(unreserve.value)
    reserved.value = reserved.value.filter((item) => item.username_normalized !== unreserve.value)
    unreserve.value = ''
  })
}
onMounted(load)
</script>
<template>
  <div class="w-wrap ua-body">
    <div class="w-between ua-lead">
      <h1>{{ t('registration') }}</h1>
      <button class="ua-btn ua-main" @click="$emit('invite')">
        <IonIcon :icon="personAddOutline" aria-hidden="true" />{{ t('invite') }}
      </button>
    </div>
    <div v-if="error" class="ua-feedback" role="alert">
      <span class="ua-error">{{ error }}</span>
      <button v-if="failed" class="ua-btn" @click="load">{{ t('retry') }}</button>
    </div>
    <div v-if="notice" class="ua-feedback ua-ok" role="status">{{ notice }}</div>
    <p v-if="!settings && !failed" class="ua-empty" role="status">{{ t('loading') }}</p>
    <template v-if="settings">
      <section class="w-surface ua-pad">
        <div class="w-between ua-mode-head">
          <h2>{{ t('who') }}</h2>
          <span v-if="!access.is_owner" class="ua-badge"
            ><IonIcon :icon="lockClosedOutline" aria-hidden="true" />{{ t('ownerOnly') }}</span
          >
        </div>
        <div class="ua-modes" role="group" :aria-label="t('mode')">
          <button
            v-for="item in modes"
            :key="item.id"
            :data-mode="item.id"
            :disabled="busy || !access.is_owner"
            :aria-pressed="settings.mode === item.id"
            :class="{ 'ua-proposed': pendingMode === item.id }"
            @click="chooseMode(item.id)"
          >
            <span class="w-between">
              <IonIcon :icon="item.icon" aria-hidden="true" />
              <small v-if="settings.mode === item.id">{{ t('current') }}</small>
            </span>
            <b>{{ t(item.id) }}</b
            ><span>{{ t(item.help) }}</span>
          </button>
        </div>
        <div v-if="access.is_owner && pendingMode" class="ua-ask" role="group" :aria-label="t('changeMode')">
          <b>{{ t(settings.mode) }} → {{ t(pendingMode) }}</b>
          <p>{{ t(pendingMode === 'closed' ? 'disableSignup' : 'enableSignup') }}</p>
          <div class="w-flex">
            <button type="button" class="ua-btn ua-main" :disabled="busy" @click="changeMode">{{ t('changeMode') }}</button>
            <button class="ua-btn" :disabled="busy" @click="pendingMode = undefined">{{ t('cancel') }}</button>
          </div>
        </div>
      </section>
      <div class="ua-split">
        <form class="w-surface ua-pad" @submit.prevent="saveSeats">
          <h2>{{ t('seats') }}</h2>
          <div class="ua-capacity">
            <div class="w-between">
              <span
                >{{ t('active') }} · <b>{{ number(settings.active_users) }}</b></span
              >
              <span v-if="settings.max_users === null">{{ t('unlimited') }}</span>
              <span v-else
                >{{ t('available') }} · {{ number(Math.max(0, settings.max_users - settings.active_users)) }}</span
              >
            </div>
            <div v-if="settings.max_users !== null" class="w-meter" aria-hidden="true">
              <span
                :style="{
                  width:
                    (settings.max_users ? Math.min(100, (settings.active_users / settings.max_users) * 100) : 100) + '%',
                }"
              ></span>
            </div>
          </div>
          <label class="ua-field"
            >{{ t('maxActive') }}
            <input
              v-model.number="seats"
              type="number"
              min="0"
              max="2147483647"
              :disabled="busy"
              :placeholder="t('unlimited')"
            />
          </label>
          <p class="ua-caption">{{ t('reduceLimit') }}</p>
          <button class="ua-btn" :disabled="busy || (seats === '' ? null : seats) === settings.max_users">
            {{ t('save') }}
          </button>
        </form>
        <form class="w-surface ua-pad" @submit.prevent="saveProjects">
          <h2>{{ t('projects') }}</h2>
          <p class="ua-sub">{{ t('globalHelp') }}</p>
          <label class="ua-field"
            >{{ t('projectLimit') }}
            <input v-model.number="projects" required type="number" min="0" max="2147483647" :disabled="busy" />
          </label>
          <p class="ua-caption">{{ t('individualHelp') }}</p>
          <button class="ua-btn" :disabled="busy || previousLimit === projects">{{ t('save') }}</button>
        </form>
      </div>
      <section v-if="access.admin_level >= 2" class="w-surface ua-pad">
        <h2>{{ storageCopy(locale.language).title }}</h2>
        <p class="ua-sub">{{ t('globalHelp') }} {{ t('individualHelp') }}</p>
        <div v-if="storageError" class="ua-feedback" role="alert">
          <span class="ua-error">{{ storageError }}</span>
          <button class="ua-btn" :disabled="busy" @click="loadStorage">{{ t('retry') }}</button>
        </div>
        <StorageLimitForm v-else-if="storageQuota !== undefined" :bytes="storageQuota" :busy="busy" @save="saveStorage" />
        <p v-else role="status">{{ t('loading') }}</p>
        <p class="ua-caption">{{ t('storageHelp') }}</p>
      </section>
      <section v-if="access.is_owner" class="w-surface ua-pad">
        <h2>{{ t('reserved') }}</h2>
        <p class="ua-sub">{{ t('reservedHelp') }}</p>
        <form id="ua-reserve" class="w-flex" @submit.prevent="reserveName">
          <input
            v-model="name"
            autocomplete="off"
            :aria-label="t('newLogin')"
            :placeholder="t('newLogin')"
            :disabled="busy"
            required
            maxlength="128"
          />
          <button class="ua-btn" :disabled="busy || !name.trim()">{{ t('add') }}</button>
        </form>
        <div id="ua-chips" class="w-flex">
          <button
            v-for="item in reserved"
            :key="item.username_normalized"
            :disabled="busy"
            :aria-label="t('release') + ' ' + item.username_normalized"
            @click="unreserve = item.username_normalized"
          >
            {{ item.username_normalized }}<IonIcon :icon="closeOutline" aria-hidden="true" />
          </button>
        </div>
        <div v-if="unreserve" class="ua-ask">
          <b>{{ t('release') }} · {{ unreserve }}</b>
          <div class="w-flex">
            <button class="ua-btn ua-main" :disabled="busy" @click="releaseName">{{ t('confirm') }}</button>
            <button class="ua-btn" :disabled="busy" @click="unreserve = ''">{{ t('cancel') }}</button>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
