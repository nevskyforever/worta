<script setup lang="ts">
import { appIcon } from '@/platform/appIcon'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { adminSession } from '@/api/admin'
import { ApiError } from '@/api/client'
import { loginErrorMessage } from '@/api/userAuth'
import { totpCopy } from '@/components/totpCopy'
import PublicLegalFooter from '@/components/agreement/PublicLegalFooter.vue'
import { useLocaleStore } from '@/stores/locale'

const router = useRouter()
const locale = useLocaleStore()
const t = locale.translate
const words = computed(() => totpCopy[locale.language])
const showPassword = ref(false)
const error = ref('')
const loading = ref(false)
async function submit(event: Event): Promise<void> {
  if (loading.value) return
  const form = event.currentTarget as HTMLFormElement
  const fields = new FormData(form)
  const username = String(fields.get('username') ?? '').trim()
  const password = String(fields.get('password') ?? '')
  loading.value = true
  error.value = ''
  try {
    await adminSession.login(username, password)
    await router.replace('/admin')
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === 'totp_cancelled') return
    error.value = reason instanceof ApiError && reason.status === 401
      ? words.value.wrong
      : t(loginErrorMessage(reason) ?? 'Не удалось войти.')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="admin-login">
    <form @submit.prevent="submit">
      <div class="brand"><img :src="appIcon" alt="">worta</div>
      <h1>{{ t('Администрирование') }}</h1>
      <label>{{ t('Имя пользователя') }}
        <input name="username" autocapitalize="none" spellcheck="false" autocomplete="username" required />
      </label>
      <label>{{ t('Пароль аккаунта') }}
        <input name="password" :type="showPassword ? 'text' : 'password'" autocomplete="current-password" required />
      </label>
      <label class="show"><input v-model="showPassword" type="checkbox" /> {{ t('Показать пароль') }}</label>
      <p v-if="error" role="alert">{{ error }}</p>
      <button type="submit" class="nf-button" :disabled="loading">{{ loading ? t('Входим…') : t('Войти') }}</button>
    </form>
    <PublicLegalFooter />
  </main>
</template>

<style scoped>
.admin-login { height: 100dvh; box-sizing: border-box; overflow-y: auto; display: grid; grid-template: minmax(min-content, 1fr) auto / minmax(0, 1fr); place-items: center; padding: 1.25rem 1.25rem 0; color: var(--nf-color-text); background: var(--nf-color-surface-muted); }
.admin-login form { box-sizing: border-box; display: grid; gap: 1rem; width: min(28rem, 100%); min-width: 0; padding: clamp(1.25rem, 4vw, 2rem); border: 1px solid var(--nf-color-border); border-radius: 1rem; background: var(--nf-color-surface); }
.brand { display: flex; align-items: center; gap: .55rem; font-size: 1.5rem; font-weight: 700; letter-spacing: -.05em; }
.brand img { width: 2rem; height: 2rem; }
h1 { margin: 0 0 .25rem; font-size: clamp(1.125rem, 5vw, 1.5rem); letter-spacing: -.03em; overflow-wrap: anywhere; }
label { display: grid; gap: .4rem; font-weight: 600; }
input:not([type=checkbox]) { box-sizing: border-box; width: 100%; min-width: 0; min-height: 2.75rem; padding: .65rem; border: 1px solid var(--nf-color-border); border-radius: .625rem; color: var(--nf-color-text); background: var(--nf-color-surface); font-size: 1rem; }
.show { display: flex; align-items: center; font-weight: 400; cursor: pointer; }
.show input { width: 1rem; height: 1rem; accent-color: var(--nf-color-primary); }
button { min-height: 2.75rem; font-size: 1rem; background: var(--nf-color-primary); color: white; }
p[role="alert"] { margin: 0; color: var(--nf-color-text); }
</style>
