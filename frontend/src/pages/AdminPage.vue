<script setup lang="ts">
import { appIcon } from '@/platform/appIcon'
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { IonIcon } from '@ionic/vue'
import {
  fileTrayOutline,
  bugOutline,
  logOutOutline,
  mailOutline,
  moonOutline,
  optionsOutline,
  peopleOutline,
  pulseOutline,
  sunnyOutline,
} from 'ionicons/icons'
import { adminApi, adminSession, type AdminAccess } from '@/api/admin'
import AdminMonitoring from '@/components/admin/AdminMonitoring.vue'
import AdminUsers from '@/components/admin/AdminUsers.vue'
import AdminInvitations from '@/components/admin/AdminInvitations.vue'
import AdminRegistration from '@/components/admin/AdminRegistration.vue'
import AdminInbox from '@/components/admin/AdminInbox.vue'
import { useAdminText } from '@/components/admin/copy'
import '@/components/admin/admin.css'

const { t, errorText } = useAdminText()
const AdminDiagnostics = defineAsyncComponent(() => import('@/components/admin/AdminDiagnostics.vue'))
const router = useRouter()
const access = ref<AdminAccess>()
const error = ref('')
const tab = ref<'monitor' | 'users' | 'invitations' | 'registration' | 'mail' | 'errors'>('monitor')
const pending = ref<number>()
const dark = ref(window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
const tabs = computed(
  () =>
    [
      { id: 'monitor', icon: pulseOutline, visible: true },
      { id: 'users', icon: peopleOutline, visible: (access.value?.admin_level ?? 0) >= 2 },
      { id: 'invitations', icon: mailOutline, visible: true },
      { id: 'registration', icon: optionsOutline, visible: (access.value?.admin_level ?? 0) >= 2 },
      { id: 'mail', icon: fileTrayOutline, visible: access.value?.is_owner === true },
      { id: 'errors', icon: bugOutline, visible: access.value?.is_owner === true },
    ] as const,
)

async function load() {
  error.value = ''
  try {
    const rights = await adminApi.access()
    if (!rights.user_id || ![1, 2, 3].includes(rights.admin_level) || typeof rights.is_owner !== 'boolean') {
      error.value = t('denied')
      return
    }
    access.value = rights
    pending.value = rights.pending_invitations
  } catch (reason) {
    error.value = errorText(reason)
  }
}
async function logout() {
  access.value = undefined
  try {
    await adminSession.logout()
  } finally {
    await router.replace('/admin/login')
  }
}
const interactions = new AbortController()
onMounted(() => {
  for (const event of ['pointerdown', 'pointermove', 'keydown', 'click', 'input', 'wheel', 'touchmove']) {
    window.addEventListener(event, adminSession.recordInput, {
      capture: true, passive: true, signal: interactions.signal,
    })
  }
  adminSession.lifetime().addEventListener('abort', () => {
    access.value = undefined
    interactions.abort()
  }, { once: true, signal: interactions.signal })
  void load()
})
onBeforeUnmount(() => interactions.abort())
</script>

<template>
  <main class="admin-console" :class="{ 'is-dark': dark }" :style="{ colorScheme: dark ? 'dark' : 'light' }">
    <header class="w-head">
      <div class="w-wrap w-between">
        <div class="w-flex">
          <div class="w-logo"><img :src="appIcon" alt="" />worta</div>
          <div class="w-context">{{ t('title') }}</div>
        </div>
        <div class="w-flex">
          <span v-if="access" class="ua-badge">{{
            access.is_owner ? t('owner') : t('level') + ' ' + access.admin_level
          }}</span>
          <button type="button" class="w-icon-btn" :aria-label="dark ? t('light') : t('dark')" @click="dark = !dark">
            <IonIcon :icon="dark ? sunnyOutline : moonOutline" aria-hidden="true" />
          </button>
          <button type="button" class="w-icon-btn" :aria-label="t('logout')" :title="t('logout')" @click="logout">
            <IonIcon :icon="logOutOutline" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
    <template v-if="access">
      <div class="ua-nav">
        <nav class="w-wrap" :aria-label="t('title')">
          <template v-for="item in tabs" :key="item.id">
            <button
              v-if="item.visible"
              type="button"
              :aria-current="tab === item.id ? 'page' : undefined"
              @click="tab = item.id"
            >
              <IonIcon :icon="item.icon" aria-hidden="true" />{{ t(item.id) }}
              <span v-if="item.id === 'invitations' && pending" id="ua-counter" :title="t('pending')">{{ pending }}</span>
            </button>
          </template>
        </nav>
      </div>
      <div v-if="tab === 'monitor'" class="w-wrap"><AdminMonitoring /></div>
      <AdminInvitations v-else-if="tab === 'invitations'" :access="access" @count="pending = $event" />
      <AdminUsers v-else-if="tab === 'users' && access.admin_level >= 2" :access="access" @navigate="tab = $event" />
      <AdminRegistration
        v-else-if="tab === 'registration' && access.admin_level >= 2"
        :access="access"
        @invite="tab = 'invitations'"
      />
      <AdminInbox v-else-if="tab === 'mail' && access.is_owner" :key="access.user_id" :access="access" />
      <AdminDiagnostics v-else-if="tab === 'errors' && access.is_owner" :key="access.user_id" :access="access" />
    </template>
    <div v-else-if="error" class="ua-empty">
      <p class="ua-error" role="alert">{{ error }}</p>
      <button class="ua-btn" @click="load">{{ t('retry') }}</button>
    </div>
    <p v-else class="ua-empty" role="status">{{ t('loading') }}</p>
  </main>
</template>
