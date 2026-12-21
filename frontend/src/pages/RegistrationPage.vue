<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watchEffect } from 'vue'
import { RouterLink } from 'vue-router'
import { ApiError, apiRequest } from '@/api/client'
import { useLocaleStore } from '@/stores/locale'
import { registrationWords, useRegistrationMode } from '@/platform/web/registration'

const props = defineProps<{ verification?: boolean }>()
const locale = useLocaleStore()
const words = computed(() => registrationWords(locale.language))
const { mode, refresh } = useRegistrationMode()
const username = ref('')
const usernameInput = ref<HTMLInputElement>()
const nameUnavailable = ref(false)
const email = ref('')
const password = ref<HTMLInputElement>()
const confirmation = ref<HTMLInputElement>()
const busy = ref(false)
const result = ref<'sent' | 'pending' | 'capacity' | 'confirmed' | 'invalid'>()
const error = ref('')
const controller = new AbortController()
let token: string | null = null

if (props.verification) {
  const url = new URL(location.href)
  token = new URLSearchParams(url.hash.slice(1)).get('token') || url.searchParams.get('token')
  history.replaceState(history.state, '', url.pathname)
  if (!token) result.value = 'invalid'
}
watchEffect(() => { document.title = (props.verification ? words.value.verify : words.value.title) + ' · worta' })
onBeforeUnmount(() => { controller.abort(); token = null })

async function submit() {
  if (busy.value || (result.value && result.value !== 'sent' && result.value !== 'invalid')) return
  const w = words.value
  error.value = ''
  nameUnavailable.value = false
  busy.value = true
  const options = { method: 'POST', signal: controller.signal }
  try {
    if (result.value === 'sent' || result.value === 'invalid') {
      const response = await apiRequest<{code:string}>('/api/v1/auth/email/verification/request', {
        ...options, body: { email: email.value.trim() },
      })
      if (response.code !== 'verification_request_accepted') throw Error()
      result.value = 'sent'
      return
    }
    if (props.verification) {
      if (!token) { result.value = 'invalid'; return }
      const response = await apiRequest<{code:string, account_status:string, activation:string}>('/api/v1/auth/email/verify', {
        ...options, body: { token },
      })
      if (response.code !== 'email_verified') throw Error()
      if (response.account_status === 'active' && ['active', 'unchanged'].includes(response.activation)) {
        result.value = 'confirmed'
      } else if (response.account_status === 'pending' && response.activation === 'capacity_reached') {
        result.value = 'capacity'
      } else if (response.account_status === 'pending' && response.activation === 'approval_required') {
        result.value = 'pending'
      } else throw Error()
      token = null
      return
    }
    if (mode.value !== 'open' && mode.value !== 'approval') return
    const secret = password.value?.value
    if (!secret || secret !== confirmation.value?.value) { error.value = w.mismatch; return }
    const response = await apiRequest<{code:string}>('/api/v1/auth/register', {
      ...options, body: { username: username.value.trim(), email: email.value.trim(), password: secret },
    })
    if (response.code !== 'registration_request_accepted') throw Error()
    result.value = 'sent'
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === 'registration_closed') {
      mode.value = 'closed'
    } else if (reason instanceof ApiError && reason.code === 'invalid_or_expired_token') {
      result.value = 'invalid'
      token = null
    } else if (reason instanceof ApiError && ['username_reserved', 'username_unavailable'].includes(reason.code)) {
      nameUnavailable.value = true
      void nextTick(() => usernameInput.value?.focus())
    } else {
      error.value = reason instanceof ApiError && reason.status === 422 ? w.error : w.unavailable
    }
  } finally { busy.value = false }
}
</script>

<template>
  <main class="join-page">
    <section>
      <img src="/icons/icon-192.webp" width="72" height="72" alt="worta">
      <h1>{{ verification ? words.verify : words.title }}</h1>
      <form @submit.prevent="submit">
        <template v-if="result">
          <p role="status">{{ words[result] }}</p>
          <template v-if="result === 'sent' || result === 'invalid'">
            <label>{{ words.email }}<input v-model.trim="email" type="email" required maxlength="320" autocomplete="email"></label>
            <button type="submit" class="nf-button" :disabled="busy">{{ words.resend }}</button>
          </template>
        </template>
        <button v-else-if="verification" type="submit" class="nf-button" :disabled="busy">{{ words.verify }}</button>
        <p v-else-if="mode === 'loading'" role="status">…</p>
        <template v-else-if="mode === 'error'">
          <p role="alert">{{ words.unavailable }}</p>
          <button type="button" class="nf-button" @click="refresh">{{ words.retry }}</button>
        </template>
        <p v-else-if="mode === 'closed'">{{ words.closed }}</p>
        <template v-else>
          <p>{{ mode === 'approval' ? words.review : words.open }}</p>
          <label>{{ words.username }}
            <input ref="usernameInput" v-model="username" required maxlength="128" autocomplete="username" autocapitalize="off"
              :readonly="busy" :aria-invalid="nameUnavailable" :aria-describedby="nameUnavailable ? 'username-error' : undefined"
              @input="nameUnavailable = false">
          </label>
          <p v-if="nameUnavailable" id="username-error" role="alert">{{ words.name }}</p>
          <label>{{ words.email }}<input v-model.trim="email" required type="email" maxlength="320" autocomplete="email"></label>
          <label>{{ words.password }}<input ref="password" type="password" required minlength="15" maxlength="1024" autocomplete="new-password"></label>
          <label>{{ words.repeat }}<input ref="confirmation" type="password" required minlength="15" maxlength="1024" autocomplete="new-password"></label>
          <p class="registration-terms">{{ words.terms }}</p>
          <button type="submit" class="nf-button" :disabled="busy || !username.trim()">{{ mode === 'approval' ? words.apply : words.submit }}</button>
        </template>
        <p v-if="error" role="alert">{{ error }}</p>
      </form>
      <RouterLink :to="{ name: 'web-login' }">{{ words.login }}</RouterLink>
    </section>
  </main>
</template>

<style scoped>
.join-page {display:flex;min-height:0;height:100dvh;overflow-y:auto;padding:clamp(.8rem,4vw,2rem);background:var(--nf-color-background);color:var(--nf-color-text)}
section{margin:auto;box-sizing:border-box;width:min(100%,28rem);padding:clamp(1.3rem,5vw,2.4rem);background:var(--nf-color-surface);border:1px solid var(--nf-color-border);border-radius:1.45rem;text-align:center;box-shadow:0 12px 36px #1527560a}
h1{font-size:1.75rem;margin:.9rem 0}img{border-radius:1.1rem}
form,label{display:grid;min-width:0;gap:.45rem;text-align:left}form{gap:.95rem;margin-bottom:1.1rem}
input{box-sizing:border-box;min-width:0;width:100%;border:1px solid var(--nf-color-border);padding:.8rem;border-radius:.65rem;background:var(--nf-color-surface);font-size:1rem;color:inherit}
form button{min-height:2.9rem}p{margin:0;line-height:1.5;text-align:center}p[role=alert]{color:var(--nf-color-danger)}a{color:var(--nf-color-primary)}
.registration-terms{font-size:.9rem;overflow-wrap:anywhere}
#username-error{margin-top:-.5rem;text-align:left}
</style>
