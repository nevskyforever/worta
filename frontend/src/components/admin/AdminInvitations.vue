<script setup lang="ts">
import { appIcon } from '@/platform/appIcon'
import { computed, onMounted, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { closeOutline, eyeOutline, mailOutline, sendOutline, timeOutline } from 'ionicons/icons'
import PublicLegalLink from '@/components/agreement/PublicLegalLink.vue'
import { adminApi, type AdminAccess, type AdminInvitation, type AdminLevel } from '@/api/admin'
import { useAdminText } from './copy'
import AdminRoleSelect from './AdminRoleSelect.vue'

const props = defineProps<{ access: AdminAccess }>()
const emit = defineEmits<{ count: [amount: number] }>()
const { t, date, errorText } = useAdminText()
const email = ref('')
const level = ref<AdminLevel | null>(null)
const list = ref<AdminInvitation[]>([])
const filter = ref<AdminInvitation['status'] | ''>('')
const filtered = computed(() => list.value.filter((item) => !filter.value || filter.value === item.status))
const busy = ref(false)
const loaded = ref(false)
const historyError = ref('')
const error = ref('')
const notice = ref('')
const revokeId = ref('')
const confirmAdmin = ref(false)
const preview = ref(false)
const emailField = ref<HTMLInputElement>()
const more = ref(false)
const loading = ref(false)
let offset = 0
let generation = 0

async function refresh(append = false) {
  const id = ++generation
  loading.value = true
  historyError.value = ''
  try {
    const page = await adminApi.invitations(append ? offset : 0)
    if (id !== generation) return
    const entries = new Map((append ? list.value : []).map((item) => [item.id, item]))
    for (const item of page) entries.set(item.id, item)
    list.value = [...entries.values()]
    offset = append ? offset + page.length : page.length
    more.value = page.length === 100
    loaded.value = true
    if (!append) {
      const count = more.value
        ? (await adminApi.access()).pending_invitations
        : page.filter((item) => item.status === 'pending').length
      if (id === generation) emit('count', count)
    }
  } catch (reason) {
    if (id === generation) historyError.value = errorText(reason)
  } finally {
    if (id === generation) loading.value = false
  }
}
function reset() {
  error.value = notice.value = ''
  confirmAdmin.value = false
}
async function send() {
  if (busy.value || !email.value.trim() || (!props.access.is_owner && level.value !== null)) return
  if (level.value !== null && !confirmAdmin.value) {
    confirmAdmin.value = true
    return
  }
  busy.value = true
  reset()
  try {
    await adminApi.issueInvitation(email.value.trim(), level.value)
    notice.value = t('sent') + ' · ' + email.value.trim()
    email.value = ''
    level.value = null
    filter.value = ''
    await refresh()
  } catch (reason) {
    error.value = errorText(reason)
  } finally {
    busy.value = false
  }
}
async function revoke(item: AdminInvitation) {
  if (busy.value || item.id !== revokeId.value || (!props.access.is_owner && item.admin_level !== null)) return
  busy.value = true
  historyError.value = ''
  try {
    await adminApi.revokeInvitation(item.id)
    revokeId.value = ''
    await refresh()
  } catch (reason) {
    historyError.value = errorText(reason)
  } finally {
    busy.value = false
  }
}
function renew(item: AdminInvitation) {
  reset()
  email.value = item.email
  level.value = props.access.is_owner ? item.admin_level : null
  emailField.value?.focus()
}
onMounted(refresh)
</script>
<template>
  <div class="w-wrap ua-body">
    <div class="ua-lead w-between">
      <h1>{{ t('invitations') }}</h1>
      <button class="ua-text" :aria-expanded="preview" @click="preview = !preview">
        <IonIcon :icon="preview ? closeOutline : eyeOutline" aria-hidden="true" />
        {{ t(preview ? 'letter' : 'recipient') }}
      </button>
    </div>
    <div class="ua-split ua-compose">
      <section class="w-surface ua-pad">
        <h2>{{ t('newInvite') }}</h2>
        <p class="ua-sub">{{ t('inviteHelp') }}</p>
        <p class="ua-sub">{{ t('invitePrivacy') }} <PublicLegalLink /></p>
        <form id="ua-send" @submit.prevent="send">
          <fieldset :disabled="busy || confirmAdmin">
            <label class="ua-field"
              >{{ t('email') }}
              <input
                ref="emailField"
                v-model="email"
                type="email"
                placeholder="name@example.org"
                maxlength="320"
                required
                autocomplete="off"
                @input="reset"
              />
            </label>
            <AdminRoleSelect v-if="access.is_owner" v-model="level" @update:model-value="reset" />
          </fieldset>
          <div class="ua-sub ua-inline"><IonIcon :icon="timeOutline" aria-hidden="true" />{{ t('validity') }}</div>
          <p v-if="error" class="ua-msg ua-error" role="alert">{{ error }}</p>
          <p v-if="notice" class="ua-msg ua-ok" role="status">{{ notice }}</p>
          <div v-if="confirmAdmin" class="ua-ask">
            <b>{{ t('inviteAdmin') }} · {{ t('level') }} {{ level }}</b>
            <span>{{ email }}</span>
            <div class="w-flex">
              <button type="submit" class="ua-btn ua-main" :disabled="busy">{{ t('confirm') }}</button>
              <button type="button" class="ua-btn" @click="reset">{{ t('cancel') }}</button>
            </div>
          </div>
          <button v-else type="submit" class="ua-btn ua-main" :disabled="busy || !email.trim()">
            <IonIcon :icon="sendOutline" aria-hidden="true" />{{ t('send') }}
          </button>
        </form>
      </section>
      <section class="ua-preview" :aria-label="t(preview ? 'recipient' : 'letter')">
        <div class="ua-sub ua-inline">
          <IonIcon :icon="mailOutline" aria-hidden="true" />{{ t(preview ? 'recipient' : 'letter') }} <b>{{ email }}</b>
        </div>
        <div class="ua-note-card">
          <div class="w-logo"><img :src="appIcon" alt="" />worta</div>
          <template v-if="preview">
            <h2>{{ t('create') }}</h2>
            <ul class="ua-steps">
              <li>{{ t('chooseName') }}</li>
              <li>{{ t('choosePassword') }}</li>
              <li v-if="level">{{ t('requireOtp') }}</li>
              <li>{{ t('acceptTerms') }}</li>
            </ul>
            <button type="button" class="ua-text" @click="preview = false">← {{ t('letter') }}</button>
          </template>
          <template v-else>
            <h2>{{ t('invited') }}</h2>
            <p>
              {{ t('emailIntro') }} <template v-if="level">{{ t('requireOtp') }}</template>
            </p>
            <button type="button" class="ua-btn ua-main" @click="preview = true">
              <IonIcon :icon="eyeOutline" aria-hidden="true" />{{ t('recipient') }}
            </button>
          </template>
        </div>
      </section>
    </div>
    <section class="w-surface ua-list">
      <div class="ua-tools w-between">
        <h2>{{ t('history') }}</h2>
        <select id="ua-invite-filter" v-model="filter" :aria-label="t('status')" :disabled="busy" @change="revokeId = ''">
          <option value="">{{ t('allStatuses') }}</option>
          <option value="pending">{{ t('awaiting') }}</option>
          <option value="accepted">{{ t('accepted') }}</option>
          <option value="expired">{{ t('expired') }}</option>
          <option value="revoked">{{ t('revoked') }}</option>
        </select>
      </div>
      <div v-if="historyError" class="ua-empty">
        <p class="ua-error" role="alert">{{ historyError }}</p>
        <button class="ua-btn" :disabled="busy || loading" @click="refresh()">{{ t('retry') }}</button>
      </div>
      <p v-else-if="!loaded || !filtered.length" class="ua-empty" role="status">{{ t(loaded ? 'empty' : 'loading') }}</p>
      <div v-else id="ua-invrows">
        <div v-for="item in filtered" :key="item.id" class="ua-entity">
          <div class="ua-grid ua-row ua-invrow">
            <div class="ua-person">
              <div>
                <b>{{ item.email }}</b>
                <small>{{ item.username || (item.status === 'pending' ? t('nameLater') : '—') }}</small>
                <small v-if="item.admin_level">{{ t('admin') }} · {{ t('level') }} {{ item.admin_level }}</small>
              </div>
            </div>
            <span class="ua-status" :class="'ua-' + item.status">{{ t(item.status) }}</span>
            <span class="ua-muted">{{
              item.status === 'pending'
                ? t('validUntil') + ' ' + date(item.expires_at, true)
                : t('issued') + ' ' + date(item.created_at, true)
            }}</span>
            <div v-if="!item.admin_level || access.is_owner" class="ua-invbuttons">
              <button
                v-if="item.status === 'pending'"
                :disabled="busy"
                class="ua-text ua-danger"
                @click="revokeId = item.id"
              >
                {{ t('withdraw') }}
              </button>
              <button v-else-if="item.status !== 'accepted'" :disabled="busy" class="ua-text" @click="renew(item)">
                {{ t('renew') }}
              </button>
            </div>
          </div>
          <div v-if="revokeId === item.id" class="ua-ask">
            <b>{{ t('withdrawAsk') }} · {{ item.email }}</b>
            <div class="w-flex">
              <button class="ua-btn ua-danger" :disabled="busy" @click="revoke(item)">{{ t('withdraw') }}</button>
              <button class="ua-btn" :disabled="busy" @click="revokeId = ''">{{ t('cancel') }}</button>
            </div>
          </div>
        </div>
      </div>
      <div v-if="more && !historyError" class="ua-tools">
        <span class="ua-caption">{{ t('filteredLoaded') }} · {{ list.length }}</span>
        <button type="button" class="ua-text" :disabled="busy || loading" @click="refresh(true)">
          {{ t(loading ? 'loading' : 'loadMore') }}
        </button>
      </div>
    </section>
  </div>
</template>
