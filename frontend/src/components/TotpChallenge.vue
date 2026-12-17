<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import { totpCopy } from './totpCopy'

const props = defineProps<{ uri?: string; disabled?: boolean }>()
const code = defineModel<string>({ required: true })
const locale = useLocaleStore()
const words = computed(() => totpCopy[locale.language])
const canvas = ref<HTMLCanvasElement>()
const manual = ref(false)
const seed = computed(() => props.uri ? new URL(props.uri).searchParams.get('secret') : '')
async function renderCode() {
  const uri = props.uri
  const element = canvas.value
  manual.value = false
  if (!uri || !element) return
  try {
    const qr = await import('qrcode')
    if (canvas.value === element && props.uri === uri) {
      await qr.toCanvas(element, uri, { width: 256, margin: 4, errorCorrectionLevel: 'M' })
    }
  } catch {
    // Manual entry remains available even if a browser cannot draw to canvas.
    manual.value = true
  }
}
function update(event: Event) {
  const field = event.target as HTMLInputElement
  field.value = field.value.replace(/[^0-9]/g, '').slice(0, 6)
  code.value = field.value
}
onMounted(renderCode)
watch(() => props.uri, renderCode, { flush: 'post' })
</script>

<template>
  <div class="totp">
    <template v-if="uri">
      <p>{{ words.scan }}</p>
      <canvas v-show="!manual" ref="canvas" :aria-label="words.setup" />
      <details :open="manual">
        <summary>{{ words.manual }}</summary>
        <code>{{ seed }}</code>
      </details>
    </template>
    <p v-else>{{ words.enter }}</p>
    <label>
      {{ words.otp }}
      <input :value="code" :disabled="disabled" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6"
        autocomplete="one-time-code" placeholder="000000" required @input="update" />
    </label>
  </div>
</template>

<style scoped>
.totp, .totp label { display: grid; min-width: 0; gap: .6rem; }
.totp p { font-size: .925rem; line-height: 1.45; margin: 0; }
.totp canvas { width: min(100%, 14rem) !important; height: auto !important; margin: auto; border-radius: .75rem; }
.totp summary { cursor: pointer; font-size: .875rem; color: var(--nf-color-primary); }
.totp code { user-select: all; -webkit-user-select: all; display: block; margin-top: .5rem; overflow-wrap: anywhere; }
.totp label { font-size: .925rem; font-weight: 600; }
.totp input {
  box-sizing: border-box; height: 3rem; min-width: 0; width: 100%; padding: 0 .375rem;
  font: 600 1.25rem ui-monospace, monospace; background: var(--nf-color-surface); color: var(--nf-color-text);
  border: 1px solid var(--nf-color-border); border-radius: .625rem; letter-spacing: .25em; text-align: center;
}
</style>
