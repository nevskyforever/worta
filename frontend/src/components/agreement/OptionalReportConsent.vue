<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { routeLocationKey } from 'vue-router'
import { consentCopy } from '@/diagnostics/consentCopy'
import { consentRevision, reportConsent, reportsAvailable, setReportConsent } from '@/diagnostics/reports'
import { useLocaleStore } from '@/stores/locale'

const props = defineProps<{ disabled?: boolean }>()
const locale = useLocaleStore()
const copy = computed(() => consentCopy[locale.language])
const terms = ref<HTMLDetailsElement>()
const selected = ref(false)
const failed = ref<'grant' | 'withdraw'>()

function reset() {
  selected.value = false
  failed.value = undefined
  if (terms.value) terms.value.open = false
}

// Ionic can retain an inactive page. A draft belongs only to the current view and terms.
const route = inject(routeLocationKey, null)
watch([() => locale.language, () => route?.fullPath, () => props.disabled, reportsAvailable, reportConsent],
  reset, { flush: 'sync' })
onDeactivated(reset)
onMounted(() => window.addEventListener('pagehide', reset))
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', reset)
  reset()
})

function select(event: Event) {
  if (!reportsAvailable.value || props.disabled || reportConsent.value || !terms.value) return
  selected.value = (event.target as HTMLInputElement).checked
  failed.value = undefined
  if (selected.value) terms.value.open = true
}

function grant() {
  if (!reportsAvailable.value || reportConsent.value || props.disabled || !selected.value || !terms.value?.open) return
  if (!setReportConsent(true, locale.language)) failed.value = 'grant'
}

function withdraw() {
  if (!terms.value || (!reportConsent.value && failed.value !== 'withdraw')) return
  if (setReportConsent(false, locale.language)) reset()
  else failed.value = 'withdraw'
}
</script>

<template>
  <div v-if="reportsAvailable" class="optional-report-consent">
    <label v-if="!reportConsent && failed !== 'withdraw'">
      <input type="checkbox" autocomplete="off" :disabled="disabled" :checked="selected"
        @change="select" @keydown.enter.prevent />
      <span>{{ copy.label }} <small>({{ copy.optional }})</small></span>
    </label>
    <strong v-else>{{ copy.title }}</strong>
    <p v-if="reportConsent" role="status">{{ copy.on }}</p>
    <details ref="terms">
      <summary>{{ copy.review }}</summary>
      <p>{{ copy.consent }}</p>
      <p>{{ copy.handling }}</p>
      <small>{{ consentRevision }}</small>
      <div v-if="selected && !reportConsent" class="report-choices">
        <button type="button" class="nf-button nf-button--secondary" @click="reset">{{ copy.decline }}</button>
        <button type="button" class="nf-button" :disabled="disabled" @click="grant">{{ copy.grant }}</button>
      </div>
    </details>
    <p v-if="failed" role="alert">{{ copy.failed }}</p>
    <button v-if="reportConsent || failed === 'withdraw'" type="button"
      class="nf-button nf-button--secondary" @click="withdraw">{{ copy.withdraw }}</button>
  </div>
</template>

<style scoped>
.optional-report-consent {
  display: grid; min-width: 0; gap: .5rem; padding-top: .9rem; border-top: 1px solid var(--nf-color-border);
  text-align: left; font-size: .9rem; line-height: 1.45; overflow-wrap: anywhere;
}
label { display: grid; grid-template-columns: auto 1fr; gap: .5rem; align-items: start; cursor: pointer; }
input { width: 1.1rem; height: 1.1rem; margin: .1rem 0 0; accent-color: var(--nf-color-primary); }
summary { color: var(--nf-color-primary); cursor: pointer; font-weight: 550; }
small { color: var(--nf-color-text-muted); }
p { margin: 0; }
details p { margin: .5rem 0; }
[role="alert"] { color: var(--nf-color-danger); }
.report-choices { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .6rem; }
button { justify-self: start; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
</style>
