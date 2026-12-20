<script setup lang="ts">
import { computed, ref } from 'vue'
import { adminApi, type AdminAccess, type AdminLevel, type AdminUser } from '@/api/admin'
import { validUserStorage } from '@/api/cloudStorage'
import { formatStorage, storageCopy } from '@/content/cloudStorage'
import { useLocaleStore } from '@/stores/locale'
import StorageLimitForm from './StorageLimitForm.vue'
import AdminRoleSelect from './AdminRoleSelect.vue'
import { useAdminText } from './copy'

const props = defineProps<{ user: AdminUser; access: AdminAccess; editable: boolean }>()
const emit = defineEmits<{ busy: [active: boolean]; changed: []; invite: [] }>()
const { t, date, errorText } = useAdminText()
type Action = 'unblock' | 'block' | 'approve' | 'reject' | 'revoke' | 'assign' | 'delete'
const busy = ref(false)
const locale = useLocaleStore()
const storage = computed(() => validUserStorage(props.user.storage) ? props.user.storage : null)
const error = ref('')
const action = ref<Action>()
const confirmation = ref('')
const custom = ref<number | ''>(props.user.max_cloud_projects_override ?? '')
const level = ref<AdminLevel | null>(props.user.admin_level)
const mayAssign = computed(() => props.access.is_owner && props.user.status === 'active' && props.user.email_verified)
const mayRemove = computed(() => props.access.is_owner && props.user.status === 'blocked' && props.user.role === 'admin')
const ownLimit = computed(() => props.access.is_owner && props.user.is_owner && props.access.user_id === props.user.id)
const actions = computed<Action[]>(() => {
  if (!props.editable || props.access.admin_level < 3) return []
  switch (props.user.status) {
    case 'active':
      return ['revoke', 'block', 'delete']
    case 'blocked':
      return ['unblock', 'delete']
    case 'pending':
      return props.user.email_verified ? ['approve', 'reject', 'delete'] : ['reject', 'delete']
    case 'rejected':
      return props.user.email_verified ? ['approve', 'delete'] : ['delete']
    default:
      return []
  }
})
function removeAdmin() {
  level.value = null
  select('assign')
}
function select(next?: Action) {
  action.value = next
  confirmation.value = error.value = ''
}
async function submit(kind: Action | 'limit' | 'storage', value: number | null = null) {
  const changeLimit = kind === 'limit' || kind === 'storage'
  if (busy.value || (!props.editable && !(ownLimit.value && changeLimit))) return
  const { id, username } = props.user
  if (changeLimit) {
    if (props.access.admin_level < 2) return
  } else {
    if (kind === 'assign' ? !(mayAssign.value || (mayRemove.value && level.value === null)) : !actions.value.includes(kind))
      return
    if (kind === 'delete' && (!username || confirmation.value !== username)) return
  }
  busy.value = true
  emit('busy', true)
  error.value = ''
  try {
    if (kind === 'limit') await adminApi.userLimit(id, value)
    else if (kind === 'storage') await adminApi.saveUserStorage(id, value)
    else if (kind === 'assign') await adminApi.changeRole(id, level.value)
    else if (kind === 'delete') await adminApi.deleteUser(id, confirmation.value)
    else if (kind === 'revoke') await adminApi.revoke(id)
    else await adminApi.lifecycle(id, kind)
    emit('changed')
  } catch (reason) {
    error.value = errorText(reason)
  } finally {
    busy.value = false
    emit('busy', false)
  }
}
</script>
<template>
  <div class="ua-more">
    <div class="ua-full">
      <b>{{ user.username }}</b
      ><b>{{ user.email }}</b>
      <span
        >{{ t(user.is_owner ? 'owner' : user.role) }}
        <template v-if="user.admin_level && !user.is_owner"> · {{ t('level') }} {{ user.admin_level }}</template>
      </span>
      <span>{{ date(user.created_at) }}</span>
      <span v-if="storage">
        {{ storageCopy(locale.language).title }} · {{ formatStorage(storage.used_bytes, locale.language, true) }} /
        {{ formatStorage(storage.quota_bytes, locale.language, true) }}
        ({{ t(storage.override_bytes === null ? 'global' : 'individual') }})
      </span>
      <span>{{ t(user.email_verified ? 'verified' : 'notVerified') }}</span>
      <span v-if="user.role === 'admin'">{{ t(user.totp_enabled ? 'otpEnabled' : 'otpPending') }}</span>
    </div>
    <template v-if="user.invitation_pending">
      <span class="ua-sub">{{ t('awaitingActivation') }}</span>
      <div>
        <button class="ua-text" @click="emit('invite')">{{ t('invitations') }} →</button>
      </div>
    </template>
    <span v-else-if="!editable && !ownLimit" class="ua-sub">{{ t('protected') }}</span>
    <template v-else>
      <template v-if="!action">
        <form class="w-flex" @submit.prevent="submit('limit', custom === '' ? null : custom)">
          <label class="ua-rowlabel"
            >{{ t('projectLimit') }}
            <input
              v-model.number="custom"
              type="number"
              min="0"
              max="2147483647"
              :disabled="busy"
              :placeholder="String(user.effective_max_cloud_projects)"
            />
          </label>
          <button type="submit" class="ua-btn ua-main" :disabled="busy">{{ t('save') }}</button>
          <button
            v-if="user.max_cloud_projects_override !== null"
            type="button"
            class="ua-btn"
            :disabled="busy"
            @click="submit('limit', null)"
          >
            {{ t('restoreGlobal') }}
          </button>
        </form>
        <StorageLimitForm v-if="storage && access.admin_level >= 2" individual :bytes="storage.override_bytes"
          :busy="busy" @save="submit('storage', $event)" />
        <div v-if="editable && mayAssign" class="w-flex ua-permissions">
          <AdminRoleSelect v-model="level" :disabled="busy" />
          <button class="ua-btn" :disabled="busy || user.admin_level === level" @click="select('assign')">
            {{ t('assign') }}
          </button>
        </div>
        <div v-if="actions.length" class="w-flex">
          <button v-if="mayRemove" class="ua-btn" :disabled="busy" @click="removeAdmin">
            {{ t('removeAdmin') }}
          </button>
          <button
            v-for="name in actions"
            :key="name"
            :disabled="busy"
            class="ua-btn"
            :class="{ 'ua-danger': ['block', 'delete', 'reject'].includes(name) }"
            @click="select(name)"
          >
            {{ t(name) }}
          </button>
        </div>
      </template>
      <form v-else class="ua-ask" @submit.prevent="submit(action)">
        <b>{{ t(action) }} · {{ user.username }}</b>
        <template v-if="action === 'assign'">
          <span>{{ level === null ? t('user') : t('admin') + ' · ' + t('level') + ' ' + level }}</span>
          <span v-if="level !== null"
            >{{ t(level === 1 ? 'rights1' : level === 2 ? 'rights2' : 'rights3') }} {{ t('requireOtp') }}</span
          >
          <span>{{ t('endSessions') }}</span>
        </template>
        <template v-else-if="action === 'delete'">
          <p class="ua-error">{{ t('deleteWarning') }}</p>
          <label class="ua-field"
            >{{ t('typeLogin') }} · {{ user.username }}
            <input v-model="confirmation" type="text" required autocomplete="off" :disabled="busy" :spellcheck="false" />
          </label>
        </template>
        <span v-else-if="action === 'block'">{{ t('blockWarning') }}</span>
        <span v-else-if="action === 'revoke'">{{ t('endSessions') }}</span>
        <span v-else>{{ t(action === 'reject' ? 'rejectWarning' : 'activateWarning') }}</span>
        <p
          v-if="
            user.role === 'admin' && (action === 'block' || action === 'delete' || (action === 'assign' && level === null))
          "
          class="ua-error"
        >
          {{ t('invitationsWillClose') }}
        </p>
        <div class="w-flex">
          <button
            class="ua-btn"
            :class="action === 'delete' ? 'ua-destructive' : 'ua-main'"
            :disabled="busy || (action === 'delete' && confirmation !== user.username)"
          >
            {{ t(action === 'delete' ? 'delete' : 'confirm') }}
          </button>
          <button type="button" class="ua-btn" :disabled="busy" @click="select()">{{ t('cancel') }}</button>
        </div>
      </form>
    </template>
    <p v-if="error" class="ua-error" role="alert">{{ error }}</p>
  </div>
</template>
