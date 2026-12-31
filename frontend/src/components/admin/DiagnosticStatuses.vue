<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { ApiError } from '@/api/client'
import { useAdminText } from './copy'
import { importLimit, previewUpdates, saveStatuses, statuses, versionPattern,
  type DiagnosticIssue, type DiagnosticStatus, type StatusChange } from './diagnosticReports'

const props = defineProps<{ mode: 'edit' | 'import'; issues: DiagnosticIssue[] }>()
const emit = defineEmits<{ close: []; verify: [updates: StatusChange[]]; failed: [reason: 'denied' | 'staleStatuses' | 'statusUnconfirmed'] }>()
const { t, number } = useAdminText()
const dialog = ref<HTMLDialogElement>()
const files = ref<File[]>([])
const text = ref('')
const status = ref<DiagnosticStatus>('in_progress')
const version = ref('')
const busy = ref(false)
const message = ref<'invalidStatuses' | 'sameStatuses' | 'staleStatuses'>()
const preview = shallowRef<ReturnType<typeof previewUpdates>>([])
const selected = ref(new Set<string>())
const controller = new AbortController()

onMounted(() => {
  const node = dialog.value!
  if (node.showModal) node.showModal()
  else node.setAttribute('open', '')
})
onBeforeUnmount(() => {
  controller.abort()
  dialog.value?.close?.()
})

const ready = computed(() => props.mode === 'edit'
  ? (status.value !== 'fixed' || versionPattern.test(version.value))
  : Boolean(text.value.trim()) !== Boolean(files.value.length))

function selectFiles(event: Event) {
  files.value = Array.from((event.target as HTMLInputElement).files ?? [])
  message.value = undefined
}
async function review() {
  if (busy.value || !ready.value) return
  busy.value = true
  message.value = undefined
  try {
    let sources: string[]
    if (props.mode === 'edit') {
      sources = [JSON.stringify({ schema: 1, updates: props.issues.map(({ id, revision }) => ({
        id, revision, status: status.value, fixed_version: status.value === 'fixed' ? version.value : null,
      })) })]
    } else if (files.value.length) {
      if (files.value.length > 2000 || files.value.reduce((sum, file) => sum + file.size, 0) > importLimit) {
        throw new Error('invalid_file')
      }
      sources = await Promise.all(files.value.map(file => file.text()))
      if (controller.signal.aborted) return
    } else {
      sources = [text.value]
    }
    const rows = previewUpdates(sources, props.issues)
    if (!rows.length) {
      message.value = 'sameStatuses'
      return
    }
    preview.value = rows
    selected.value = new Set(rows.map(({ issue }) => issue.id))
  } catch (reason) {
    message.value = reason instanceof Error && reason.message === 'stale_file' ? 'staleStatuses' : 'invalidStatuses'
  } finally { busy.value = false }
}

async function apply() {
  if (busy.value || !selected.value.size) return
  busy.value = true
  const updates = preview.value.filter(row => selected.value.has(row.issue.id)).map(row => row.change)
  try {
    await saveStatuses(updates, controller.signal)
    if (!controller.signal.aborted) emit('verify', updates)
  } catch (reason) {
    if (controller.signal.aborted) return
    if (reason instanceof ApiError && [401, 403].includes(reason.status)) emit('failed', 'denied')
    else if (reason instanceof ApiError && reason.status === 409) emit('failed', 'staleStatuses')
    else emit('verify', updates) // A lost response requires read-back, never a second write.
  } finally { busy.value = false }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="status-heading" @cancel.prevent="!busy && emit('close')">
    <form @submit.prevent="preview.length ? apply() : review()">
      <h2 id="status-heading">{{ t(preview.length ? 'previewStatuses' : mode === 'edit' ? 'editStatuses' : 'importStatuses') }}</h2>
      <template v-if="preview.length">
        <label class="choice">
          <input type="checkbox" :checked="selected.size === preview.length" :disabled="busy"
            @change="selected = selected.size === preview.length ? new Set() : new Set(preview.map(row => row.issue.id))" />
          {{ t('allMatches') }} · {{ number(selected.size) }} / {{ number(preview.length) }}
        </label>
        <div class="changes">
          <label v-for="{ issue, change } in preview" :key="issue.id" class="choice">
            <input v-model="selected" type="checkbox" :value="issue.id" :disabled="busy" />
            <span>
              <strong>{{ issue.error }}</strong> · {{ issue.platform }} · {{ issue.subsystem }} / {{ issue.operation }} / {{ issue.location }}
              <br />{{ t(issue.status) }} {{ issue.fixed_version }} → <b>{{ t(change.status) }} {{ change.fixed_version }}</b>
            </span>
          </label>
        </div>
      </template>
      <template v-else-if="mode === 'edit'">
        <p>{{ t('selected') }} · {{ number(issues.length) }}</p>
        <label>{{ t('status') }}
          <select v-model="status" :disabled="busy">
            <option v-for="name in statuses" :key="name" :value="name">{{ t(name) }}</option>
          </select>
        </label>
        <label v-if="status === 'fixed'">{{ t('fixVersion') }}
          <input v-model.trim="version" placeholder="6.0.15" maxlength="14" autocomplete="off" required />
        </label>
      </template>
      <template v-else>
        <p>{{ t('uploadHint') }}</p>
        <code>{{ statuses.join(' · ') }}</code>
        <label>{{ t('files') }}
          <input type="file" multiple accept=".json,application/json" :disabled="busy || !!text.trim()" @change="selectFiles" />
        </label>
        <label>{{ t('pasteReport') }}
          <textarea v-model="text" rows="5" autocomplete="off" spellcheck="false" :maxlength="importLimit"
            :disabled="busy || !!files.length" />
        </label>
      </template>
      <p v-if="message" role="alert" class="ua-error">{{ t(message) }}</p>
      <div class="w-flex actions">
        <button class="ua-btn" type="button" :disabled="busy" @click="emit('close')">{{ t('cancel') }}</button>
        <button class="ua-btn ua-main" type="submit" :disabled="busy || (preview.length ? !selected.size : !ready)">
          {{ t(busy ? 'loading' : preview.length ? 'confirmStatuses' : 'previewStatuses') }}
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  width: min(39rem, 94vw); max-height: 92dvh; overflow-y: auto; overscroll-behavior: contain;
  color: var(--ink); background: var(--panel); border: 1px solid var(--hair);
  border-radius: 16px; padding: clamp(16px, 3cqw, 28px);
}
dialog::backdrop { background: rgb(14 30 59 / 44%); }
form, label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; overflow-wrap: anywhere; }
form { gap: 16px; }
textarea { width: 100%; padding: 10px; resize: vertical; font: inherit; color: var(--ink);
  background: var(--faint); border: 1px solid var(--ua-line); border-radius: 9px; }
.actions { flex-wrap: wrap; justify-content: flex-end; }
.changes { max-height: 45dvh; overflow: auto; }
.choice { display: flex; align-items: center; padding: 10px 0; border-bottom: 1px solid var(--hair); }
.choice span { min-width: 0; }
.choice input[type=checkbox] { width: 17px; height: 17px; min-height: 0; padding: 0; flex-shrink: 0; accent-color: var(--ua-fill); }
</style>
