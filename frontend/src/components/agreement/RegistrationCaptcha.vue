<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { SupportedLanguage } from '@/types/api'

const props = defineProps<{ language: SupportedLanguage }>()
const emit = defineEmits<{ proof: [value: string] }>()
const container = ref<HTMLDivElement>()
const failed = ref(false)
const widgetLanguage = { ru: 'ru', en: 'en', es: 'es-es', de: 'de', fr: 'fr-fr', pt_BR: 'pt-br' }
const retry = {
  ru: 'Повторить проверку', en: 'Retry verification', es: 'Reintentar verificación',
  de: 'Überprüfung wiederholen', fr: 'Réessayer la vérification', pt_BR: 'Repetir verificação',
}
const lifetime = new AbortController()

async function load() {
  failed.value = false
  try {
    await import('altcha')
    // Load the bundled worker from our own origin. The site's CSP disallows
    // ALTCHA's default blob: worker, including on a direct visit to /register.
    const { default: PbkdfWorker } = await import('altcha/workers/pbkdf2?worker')
    globalThis.$altcha.algorithms.set('PBKDF2/SHA-256', () => new PbkdfWorker())
    await Promise.all([import('altcha/i18n/ru'), import('altcha/i18n/de'), import('altcha/i18n/es-es'),
      import('altcha/i18n/fr-fr'), import('altcha/i18n/pt-br')])
    if (!container.value || lifetime.signal.aborted) return
    const widget = document.createElement('altcha-widget')
    widget.setAttribute('challenge', '/api/v1/auth/registration/captcha')
    widget.setAttribute('language', widgetLanguage[props.language])
    widget.setAttribute('type', 'checkbox')
    widget.setAttribute('configuration', JSON.stringify({ hideFooter: true }))
    widget.setAttribute('auto', 'off')
    const options = { signal: lifetime.signal }
    widget.addEventListener('statechange', (event) => {
      const { state, payload } = (event as CustomEvent<{ state: string; payload?: string }>).detail
      emit('proof', state === 'verified' && payload ? payload : '')
    }, options)
    widget.addEventListener('verified', (event) => {
      emit('proof', (event as CustomEvent<{ payload: string }>).detail.payload)
    }, options)
    widget.addEventListener('expired', () => emit('proof', ''), options)
    container.value.replaceChildren(widget)
  } catch {
    if (!lifetime.signal.aborted) {
      container.value?.replaceChildren()
      failed.value = true
      emit('proof', '')
    }
  }
}

onMounted(load)
onBeforeUnmount(() => lifetime.abort())
</script>

<template>
  <div ref="container" class="registration-captcha"></div>
  <button v-if="failed" class="nf-button" type="button" @click="load">{{ retry[language] }}</button>
</template>

<style scoped>
.registration-captcha { min-width: 0; --altcha-max-width: 100%; }
.registration-captcha:empty { display: none; }
</style>
