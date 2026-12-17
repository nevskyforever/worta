<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { cancelTotpLogin as cancel, pendingTotp, type TotpProblem } from '@/api/totp'
import { useLocaleStore } from '@/stores/locale'
import TotpChallenge from './TotpChallenge.vue'
import { totpCopy } from './totpCopy'

const route = useRoute()
const locale = useLocaleStore()
const words = computed(() => totpCopy[locale.language])
const dialog = ref<HTMLDialogElement>()
const code = ref('')
const busy = ref(false)
const problem = ref<TotpProblem>()
const blocked = computed(() => problem.value !== undefined && problem.value !== 'totp_invalid')
let timer: ReturnType<typeof setTimeout> | undefined

function clearPrompt() {
  clearTimeout(timer)
  code.value = ''
  busy.value = false
  problem.value = undefined
}
watch(pendingTotp, (pending) => {
  clearPrompt()
  if (!pending) {
    dialog.value?.close()
    return
  }
  problem.value = pending.problem
  if (!dialog.value?.open) dialog.value?.showModal()
  if (!pending.problem) timer = setTimeout(() => {
    if (pendingTotp.value === pending && !busy.value) {
      code.value = ''
      problem.value = 'totp_expired'
    }
  }, 300000)
}, { flush: 'post', immediate: true })
watch(() => route.fullPath, cancel)
onBeforeUnmount(() => { clearPrompt(); cancel() })

async function submit() {
  const request = pendingTotp.value
  if (!request || busy.value || blocked.value || !/^[0-9]{6}$/.test(code.value)) return
  busy.value = true
  const verify = request.verify(code.value)
  code.value = ''
  const reason = await verify
  if (pendingTotp.value === request) {
    busy.value = false
    problem.value = reason
    dialog.value?.querySelector('input')?.focus()
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="totp-dialog" aria-labelledby="totp-heading" @cancel.prevent="!busy && cancel()">
      <form v-if="pendingTotp" @submit.prevent="submit">
        <h2 id="totp-heading">{{ pendingTotp.uri ? words.setup : words.login }}</h2>
        <TotpChallenge v-if="!blocked" v-model="code" :uri="pendingTotp.uri" :disabled="busy" />
        <p v-if="problem" role="alert">{{ words[problem] }}</p>
        <div>
          <button type="button" class="nf-button" :disabled="busy" @click="cancel">{{ blocked ? words.close : words.cancel }}</button>
          <button v-if="!blocked" type="submit" class="nf-button confirm" :disabled="busy || code.length !== 6">
            {{ words.verify }}
          </button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.totp-dialog {
  box-sizing: border-box; width: min(27rem, calc(100vw - 1.5rem)); max-height: calc(100dvh - 2rem); margin: auto;
  padding: clamp(1rem, 4vw, 1.5rem); background: var(--nf-color-surface); color: var(--nf-color-text);
  border: 1px solid var(--nf-color-border); border-radius: 1rem; box-shadow: 0 1rem 4rem #13204724;
}
.totp-dialog::backdrop { background: #10193370; }
form { display: grid; gap: 1rem; }
h2 { margin: 0; font-size: 1.35rem; letter-spacing: -.025em; }
p { margin: 0; color: var(--nf-color-danger, #c44a42); }
form > div:last-child { display: flex; justify-content: flex-end; gap: .75rem; flex-wrap: wrap; }
button { min-height: 2.75rem; }
.confirm { background: var(--nf-color-primary); color: white; }
</style>
