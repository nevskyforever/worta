<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import {
  arrowDownOutline,
  arrowUpOutline,
  banOutline,
  checkmarkCircleOutline,
  chevronBackOutline,
  chevronDownOutline,
  chevronForwardOutline,
  closeOutline,
  ellipsisHorizontal,
  lockClosedOutline,
  peopleOutline,
  personAddOutline,
  searchOutline,
  shieldCheckmarkOutline,
  timeOutline,
} from 'ionicons/icons'
import { adminApi, type AccountStatus, type AdminAccess, type AdminUser, type AdminUsers } from '@/api/admin'
import { useAdminText } from './copy'
import { validUserStorage, type UserStorage } from '@/api/cloudStorage'
import { formatStorage, storageCopy, storageLevel, storagePercent } from '@/content/cloudStorage'
import { useLocaleStore } from '@/stores/locale'
import UserActions from './UserActions.vue'

const props = defineProps<{ access: AdminAccess }>()
defineEmits<{ navigate: [tab: 'registration' | 'invitations'] }>()
const { t, number, date, errorText } = useAdminText()
const locale = useLocaleStore()
const onlyWarning = ref(false)
function storageSummary(usage: UserStorage) {
  const label = storageCopy(locale.language).title
  const percent = usage.quota_bytes ? ' · ' + storagePercent(usage) + '%' : ''
  return label + ' · ' + formatStorage(usage.used_bytes, locale.language) + ' / '
    + formatStorage(usage.quota_bytes, locale.language) + percent
}
const filters = [
  { id: '', label: 'allUsers', icon: peopleOutline, color: 'blue' },
  { id: 'active', label: 'active', icon: checkmarkCircleOutline, color: 'teal' },
  { id: 'pending', label: 'awaiting', icon: timeOutline, color: 'amber' },
  { id: 'blocked', label: 'banned', icon: banOutline, color: 'red' },
] as const
const colors = ['blue', 'purple', 'teal', 'amber', 'red']
const query = ref('')
const role = ref('')
const status = ref<AccountStatus | ''>('')
const desc = ref(true)
const selected = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const data = ref<AdminUsers>()
const loading = ref(true)
const settings = ref<Awaited<ReturnType<typeof adminApi.registration>>>()
const size = 20
const page = ref(1)
const pages = computed(() => Math.ceil((data.value?.total ?? 0) / size))
const pageNumbers = computed(() =>
  [...new Set([1, page.value - 1, page.value, page.value + 1, pages.value])].filter((p) => p > 0 && p <= pages.value),
)
const total = computed(() => Object.values(data.value?.counts ?? {}).reduce((a, b) => a + b, 0))
const start = computed(() => (page.value - 1) * size)
let timer: ReturnType<typeof setTimeout> | undefined
let generation = 0

function initials(name: string) {
  return name
    .split(/[-._ ]/)
    .filter(Boolean)
    .map((part) => [...part][0])
    .slice(0, 2)
    .join('')
    .toLocaleUpperCase()
}
function canEdit(user: AdminUser) {
  return (
    !user.is_owner &&
    user.id !== props.access.user_id &&
    !user.invitation_pending &&
    (user.role === 'user' || props.access.is_owner)
  )
}
async function load(id: number) {
  const params = new URLSearchParams({
    limit: String(size),
    offset: String(start.value),
    order: desc.value ? 'desc' : 'asc',
  })
  if (onlyWarning.value) params.set('storage_warning', 'true')
  if (query.value.trim()) params.set('search', query.value.trim())
  if (role.value) params.set('role', role.value)
  if (status.value) params.set('status', status.value)
  try {
    const next = await adminApi.users(params.toString())
    if (id !== generation) return
    if (start.value >= next.total && page.value > 1) {
      changePage(Math.max(1, Math.ceil(next.total / size)), false, notice.value)
      return
    }
    data.value = next
  } catch (reason) {
    if (id === generation) {
      error.value = errorText(reason)
      data.value = undefined
    }
  } finally {
    if (id === generation) loading.value = false
  }
}
function changePage(next = 1, wait = false, message = '') {
  clearTimeout(timer)
  page.value = next
  selected.value = error.value = ''
  notice.value = message
  loading.value = true
  const id = ++generation
  if (wait)
    timer = setTimeout(() => {
      void load(id)
    }, 260)
  else void load(id)
}
function filterBy(next: AccountStatus | '') {
  status.value = next
  changePage()
}
function sortByRegistration() {
  desc.value = !desc.value
  changePage()
}
function reset() {
  onlyWarning.value = false
  query.value = role.value = status.value = ''
  changePage()
}
async function loadCapacity() {
  try {
    settings.value = await adminApi.registration()
  } catch {
    settings.value = undefined
  }
}
function changed() {
  changePage(page.value, false, t('saved'))
  void loadCapacity()
}
function toggle(user: AdminUser) {
  if (busy.value) return
  selected.value = user.id === selected.value ? '' : user.id
  notice.value = ''
}
onMounted(() => {
  changePage()
  void loadCapacity()
})
onUnmounted(() => {
  generation++
  clearTimeout(timer)
})
</script>
<template>
  <div class="w-wrap ua-body">
    <div class="ua-lead w-between">
      <h1>{{ t('users') }}</h1>
      <div class="w-flex ua-actions">
        <button v-if="settings" class="ua-btn ua-access" @click="$emit('navigate', 'registration')">
          <IonIcon :icon="lockClosedOutline" aria-hidden="true" />{{ t(settings.mode) }}
          <IonIcon :icon="chevronDownOutline" aria-hidden="true" />
        </button>
        <button class="ua-btn ua-main" @click="$emit('navigate', 'invitations')">
          <IonIcon :icon="personAddOutline" aria-hidden="true" />{{ t('invite') }}
        </button>
      </div>
    </div>
    <div class="ua-filters" role="group" :aria-label="t('status')">
      <button
        v-for="item in filters"
        :key="item.id"
        :style="{ '--tone': 'var(--' + item.color + ')' }"
        :disabled="busy"
        :aria-pressed="status === item.id"
        @click="filterBy(item.id)"
      >
        <span class="ua-ico"><IonIcon :icon="item.icon" aria-hidden="true" /></span>
        <span class="ua-fdata">
          <span>{{ t(item.label) }}</span>
          <b>{{ data ? number(item.id ? data.counts[item.id] : total) : '—' }}</b>
        </span>
      </button>
    </div>
    <p v-if="notice" role="status" class="ua-ok">{{ notice }}</p>
    <section class="w-surface ua-list" :aria-label="t('users')">
      <div class="ua-tools">
        <label class="ua-search">
          <IonIcon :icon="searchOutline" aria-hidden="true" />
          <input
            v-model="query"
            type="search"
            maxlength="320"
            :aria-label="t('search')"
            :placeholder="t('search')"
            autocomplete="off"
            :disabled="busy"
            @input="changePage(1, true)"
            @keydown.enter="changePage()"
          />
        </label>
        <div class="ua-selects">
          <select v-model="role" :aria-label="t('role')" :disabled="busy" @change="changePage()">
            <option value="">{{ t('allRoles') }}</option>
            <option value="user">{{ t('users') }}</option>
            <option value="admin">{{ t('admins') }}</option>
          </select>
          <select v-model="status" :aria-label="t('status')" :disabled="busy" @change="changePage()">
            <option value="">{{ t('allStatuses') }}</option>
            <option value="active">{{ t('active') }}</option>
            <option value="pending">{{ t('awaiting') }}</option>
            <option value="blocked">{{ t('banned') }}</option>
            <option value="rejected">{{ t('rejected') }}</option>
          </select>
        </div>
      </div>
      <button type="button" class="ua-btn ua-storage-filter" :aria-pressed="onlyWarning" :disabled="busy"
        @click="onlyWarning = !onlyWarning; changePage()">
        <IonIcon :icon="checkmarkCircleOutline" aria-hidden="true" />
        {{ t('limitedStorage') }}
      </button>
      <div class="ua-grid ua-cols">
        <span>{{ t('user') }}</span
        ><span>{{ t('status') }}</span
        ><span>{{ t('projectLimit') }}</span>
        <button id="ua-sort" :disabled="busy" @click="sortByRegistration">
          {{ t('registration')
          }}<IonIcon :icon="desc ? arrowDownOutline : arrowUpOutline" :aria-label="desc ? t('newest') : t('oldest')" />
        </button>
      </div>
      <div v-if="error" class="ua-empty">
        <p class="ua-error" role="alert">{{ error }}</p>
        <button class="ua-btn" @click="changePage(page)">{{ t('retry') }}</button>
      </div>
      <div v-else-if="loading" class="ua-empty" role="status">{{ t('loading') }}</div>
      <div v-else-if="!data?.users.length" class="ua-empty" role="status">
        <b>{{ t('noUsers') }}</b
        ><button class="ua-btn" @click="reset">{{ t('reset') }}</button>
      </div>
      <template v-else>
        <div v-for="(u, index) in data.users" :key="u.id" class="ua-entity">
          <div class="ua-grid ua-row" @click="toggle(u)">
            <div class="ua-person">
              <span
                class="ua-avatar"
                :style="{ '--tone': 'var(--' + colors[index % colors.length] + ')' }"
                aria-hidden="true"
                >{{ initials(u.username || u.email) }}</span
              >
              <div>
                <div class="ua-display">
                  <b>{{ u.username || t('nameLater') }}</b>
                  <IonIcon v-if="u.role === 'admin'" :icon="shieldCheckmarkOutline" :aria-label="t('admin')" />
                </div>
                <small>{{ u.email }}</small>
              </div>
            </div>
            <span class="ua-status" :class="'ua-' + u.status">{{ t(u.status) }}</span>
            <div class="ua-lim">
              {{ number(u.effective_max_cloud_projects) }}
              <span class="ua-limit-note">{{ t(u.max_cloud_projects_override === null ? 'global' : 'individual') }}</span>
            </div>
            <div class="ua-date">{{ date(u.created_at) }}</div>
            <button
              class="ua-ellipsis"
              :disabled="busy"
              :aria-expanded="u.id === selected"
              :aria-label="t('manage') + ' ' + (u.username || u.email)"
            >
              <IonIcon :icon="u.id === selected ? closeOutline : ellipsisHorizontal" aria-hidden="true" />
            </button>
            <div v-if="validUserStorage(u.storage)" class="ua-storage-summary"
              :data-level="storageLevel(storagePercent(u.storage))">
              <span>{{ storageSummary(u.storage) }} · {{ t(u.storage.override_bytes === null ? 'global' : 'individual') }}</span>
              <span class="ua-meter" aria-hidden="true"><span :style="{ width: storagePercent(u.storage) + '%' }" /></span>
            </div>
            <small v-else class="ua-storage-summary">{{ storageCopy(locale.language).failed }}</small>
          </div>
          <UserActions
            v-if="selected === u.id"
            :access="access"
            :user="u"
            :editable="canEdit(u)"
            @busy="busy = $event"
            @changed="changed"
            @invite="$emit('navigate', 'invitations')"
          />
        </div>
        <div class="ua-paging w-between">
          <span aria-live="polite"
            >{{ number(start + 1) }}–{{ number(start + data.users.length) }} {{ t('of') }} {{ number(data.total) }}</span
          >
          <div v-if="pages > 1" id="ua-pages" class="w-flex">
            <button :disabled="busy || page <= 1" :aria-label="t('prev')" @click="changePage(page - 1)">
              <IonIcon :icon="chevronBackOutline" aria-hidden="true" />
            </button>
            <template v-for="(p, i) of pageNumbers" :key="p">
              <span v-if="i && p - pageNumbers[i - 1]! > 1">…</span>
              <button :disabled="busy" :aria-current="page === p ? 'page' : undefined" @click="changePage(p)">
                {{ p }}
              </button>
            </template>
            <button :disabled="busy || page >= pages" :aria-label="t('next')" @click="changePage(page + 1)">
              <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
            </button>
          </div>
        </div>
      </template>
    </section>
    <div v-if="settings" class="ua-seats">
      <span
        >{{ t('active') }} · <b>{{ number(settings.active_users) }}</b>
        {{ settings.max_users === null ? t('unlimited') : t('of') + ' ' + number(settings.max_users) }}</span
      >
      <button class="ua-text" @click="$emit('navigate', 'registration')">{{ t('configureLimits') }} →</button>
    </div>
  </div>
</template>
