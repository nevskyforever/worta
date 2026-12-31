<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { closeOutline, documentTextOutline } from 'ionicons/icons'
import { canConfirmDocuments, confirmationFor, type LegalDocument } from '@/api/legalDocuments'
import { useLayoutQuery } from '@/composables/useLayoutQuery'
import { useLocaleStore } from '@/stores/locale'
import CloudLegalDocuments from './CloudLegalDocuments.vue'
import CloudLegalDocumentText from './CloudLegalDocumentText.vue'
import { cloudLegalCopy } from './cloudLegalCopy'

const props = defineProps<{
  documents: readonly LegalDocument[]
  busy: boolean
  error?: string | null
  stale?: boolean
  canRefresh?: boolean
}>()
const emit = defineEmits<{ close: []; accept: [checked: Record<string, boolean>]; refresh: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const words = computed(() => cloudLegalCopy[locale.language])
const id = useId()
const dialog = ref<HTMLDialogElement>()
const title = ref<HTMLElement>()
const active = ref(0)
const compact = useLayoutQuery('(max-width: 43rem), (max-height: 32rem)')
const confirmed = ref<Record<string, boolean>>({})
const valid = computed(() => canConfirmDocuments(props.documents))
const canAccept = computed(() => valid.value && !props.busy
  && props.documents.every(item => !item.mandatory || confirmed.value[item.document_id] === true))
// Web returns fresh document objects on every read. Only reuse checks for the same terms.
const revision = computed(() => valid.value && JSON.stringify(props.documents.map(confirmationFor)))
watch([revision, () => locale.language, () => props.stale], () => {
  confirmed.value = {}
  active.value = 0
  title.value?.focus({ preventScroll: true })
}, { flush: 'post' })

let opener: HTMLElement | null = null
onMounted(() => {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  dialog.value?.showModal()
  title.value?.focus({ preventScroll: true })
})
onBeforeUnmount(() => {
  dialog.value?.close?.()
  // The sign-in form may already have disappeared by the time the review opened.
  const target = opener?.isConnected && opener !== document.body
    ? opener : document.querySelector<HTMLElement>('[data-open-legal-review]')
  target?.focus({ preventScroll: true })
})

function navigate(event: KeyboardEvent) {
  const count = props.documents.length
  switch (event.key) {
    case 'ArrowLeft': active.value = (active.value + count - 1) % count; break
    case 'ArrowRight': active.value = (active.value + 1) % count; break
    case 'Home': active.value = 0; break
    case 'End': active.value = count - 1; break
    default: return
  }
  event.preventDefault()
  dialog.value?.querySelectorAll<HTMLButtonElement>('[role=tab]')[active.value]?.focus()
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="legal-review" :class="{ 'legal-review--reader': valid }"
      aria-modal="true" :aria-labelledby="`${id}-title`"
      :aria-describedby="`${id}-status`" :aria-busy="busy"
      @keydown.stop @cancel.prevent="!busy && emit('close')">
      <header>
        <IonIcon class="legal-review__icon" :icon="documentTextOutline" aria-hidden="true" />
        <div>
          <h2 :id="`${id}-title`" ref="title" tabindex="-1">{{ words.title }}</h2>
          <p :id="`${id}-status`" :role="error || stale ? 'alert' : 'status'">
            {{ stale ? words.stale : error || words.review }}
          </p>
        </div>
        <button type="button" class="legal-review__close" :disabled="busy" :aria-label="t('Закрыть')" @click="emit('close')">
          <IonIcon :icon="closeOutline" aria-hidden="true" />
        </button>
      </header>

      <div v-if="valid" :key="String(revision)" class="legal-review__reader">
        <select v-if="compact" v-model="active" :aria-label="words.title">
          <option v-for="(item, index) in documents" :key="item.document_id"
            :value="index" :lang="item.language.replace('_', '-')">{{ item.title }}</option>
        </select>
        <div v-else class="legal-review__tabs" role="tablist" :aria-label="words.title" @keydown="navigate">
          <button v-for="(item, index) in documents" :id="`${id}-tab-${index}`" :key="item.document_id"
            type="button" role="tab" :aria-controls="`${id}-panel-${index}`" :aria-selected="index === active"
            :tabindex="index === active ? 0 : -1" :lang="item.language.replace('_', '-')" @click="active = index">
            {{ item.title }}
          </button>
        </div>
        <section v-for="(item, index) in documents" :id="`${id}-panel-${index}`" :key="item.document_id"
          :role="compact ? 'region' : 'tabpanel'" :aria-labelledby="`${id}-tab-${index}`" tabindex="0" :hidden="active !== index">
          <h3 v-if="compact" :id="`${id}-tab-${index}`" :lang="item.language.replace('_', '-')">{{ item.title }}</h3>
          <CloudLegalDocumentText :document="item" />
        </section>
      </div>
      <p v-else-if="!error && !busy" role="alert">{{ words.unavailable }}</p>

      <form @submit.prevent="canAccept && emit('accept', confirmed)">
        <CloudLegalDocuments v-if="valid" v-model="confirmed" confirmations-only
          :documents="documents" :disabled="busy" />
        <div class="legal-review__actions">
          <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="emit('close')">
            {{ t('Позже') }}
          </button>
          <button v-if="valid" class="nf-button" type="submit" :disabled="!canAccept">
            <IonSpinner v-if="busy" name="crescent" aria-hidden="true" />
            {{ words.submit }}
          </button>
          <button v-else-if="canRefresh" class="nf-button" type="button" :disabled="busy" @click="emit('refresh')">
            <IonSpinner v-if="busy" name="crescent" aria-hidden="true" />
            {{ t('Проверить статус на сервере') }}
          </button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.legal-review {
  --edge: clamp(var(--nf-space-2), 3vmin, var(--nf-space-4));
  --edge-x: max(var(--edge), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px));
  --edge-y: max(var(--edge), env(safe-area-inset-top, 0px), env(safe-area-inset-bottom, 0px));

  position: fixed;
  inset: 0;
  box-sizing: border-box;
  width: 52rem;
  max-width: calc(100vw - 2 * var(--edge-x));
  max-height: calc(100vh - 2 * var(--edge-y));
  max-height: calc(100dvh - 2 * var(--edge-y));
  margin: auto;
  padding: var(--nf-space-5);
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface-raised);
  box-shadow: var(--nf-shadow-card);
  color: var(--nf-color-text);
  text-align: left;
}

.legal-review[open] { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--nf-space-3); }
.legal-review--reader { height: 46rem; grid-template-rows: auto minmax(7rem, 1fr) auto; }
.legal-review::backdrop { background: rgb(0 0 0 / 40%); }
header { display: flex; align-items: flex-start; gap: var(--nf-space-3); }
.legal-review__icon {
  flex: none;
  padding: var(--nf-space-2);
  border-radius: 50%;
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
  font-size: 1.4rem;
}
h2 { margin: 0; font-size: 1.2rem; line-height: 1.25; }
h3 { margin: var(--nf-space-2) 0 0; font-size: .95rem; line-height: 1.35; }
p { margin: var(--nf-space-1) 0 0; color: var(--nf-color-text-muted); font-size: .9rem; line-height: 1.45; }
[role="alert"] { color: var(--nf-color-danger); }
.legal-review__close {
  flex: none;
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  margin-left: auto;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--nf-color-text-muted);
  font-size: 1.35rem;
  cursor: pointer;
}
.legal-review__close:hover { background: var(--nf-color-surface-muted); color: var(--nf-color-text); }
.legal-review__reader { display: grid; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr); gap: var(--nf-space-2); }
select {
  min-width: 0;
  width: 100%;
  min-height: 2.5rem;
  padding: var(--nf-space-2);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-text);
  text-overflow: ellipsis;
}
.legal-review__tabs { display: flex; gap: var(--nf-space-1); overflow-x: auto; }
[role="tab"] {
  flex: 1 0 9rem;
  padding: var(--nf-space-2);
  border: 1px solid transparent;
  border-radius: var(--nf-radius-sm);
  background: transparent;
  color: var(--nf-color-text-muted);
  font-size: .9rem;
  line-height: 1.3;
  cursor: pointer;
}
[role="tab"]:hover { background: var(--nf-color-surface-muted); color: var(--nf-color-text); }
[role="tab"][aria-selected="true"] { border-color: var(--nf-color-primary); background: var(--nf-color-primary-soft); color: var(--nf-color-primary); }
[role="tab"]:focus-visible, section:focus-visible { outline: 2px solid var(--nf-color-primary); outline-offset: -2px; }
section {
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: var(--nf-space-1) var(--nf-space-3) var(--nf-space-3);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-muted);
  user-select: text;
  -webkit-user-select: text;
}
form { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--nf-space-3); }
.legal-documents {
  /* Expanded optional terms or increased text size must not push the actions off screen. */
  max-height: 35vh;
  max-height: 35dvh;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.legal-review__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--nf-space-2); }
.nf-button { min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
@media (max-width: 36rem), (max-height: 32rem) {
  .legal-review { padding: var(--nf-space-3); }
  .legal-review[open], header, form { gap: var(--nf-space-2); }
  .legal-review__icon { display: none; }
  h2 { font-size: 1.05rem; }
  .legal-review__actions { flex-wrap: nowrap; }
  .nf-button { padding-inline: var(--nf-space-2); }
}
@media (max-height: 26rem) {
  .legal-review--reader { grid-template-rows: auto minmax(5.5rem, 1fr) auto; }
  header [role="status"] { display: none; }
  .legal-documents { max-height: 26vh; max-height: 26dvh; }
}
</style>
