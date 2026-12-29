<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { announceDataChange } from '@/services/dataChanges'

import { QuickNotesFullError, type QuickNotesRepository } from '@/core/repositories/notes'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import { QUICK_NOTE_MAX_LENGTH, type QuickNote } from '@/types/notes'

const props = defineProps<{ repository: QuickNotesRepository }>()
const emit = defineEmits<{ close: [] }>()
const t = useLocaleStore().translate
const notifications = useNotificationsStore()
const saveShortcut = /Mac/.test(navigator.platform) ? '⌘Enter' : 'Ctrl+Enter'
const dialog = ref<HTMLDialogElement>()
const input = ref<HTMLTextAreaElement>()
const content = ref('')
const tooLong = computed(() => content.value.length > QUICK_NOTE_MAX_LENGTH)
const busy = ref(false)
const error = ref('')
let pending: QuickNote | undefined

onMounted(() => {
  if (dialog.value?.showModal) dialog.value.showModal()
  else dialog.value?.setAttribute('open', '')
  input.value?.focus()
})
onBeforeUnmount(() => dialog.value?.close?.())

function close() {
  if (!busy.value) emit('close')
}

async function submit(event: Event) {
  if (event instanceof KeyboardEvent && (event.isComposing || event.repeat)) return
  if (busy.value || !content.value.trim() || tooLong.value) return
  busy.value = true
  error.value = ''
  try {
    if (pending?.content !== content.value) {
      pending = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), content: content.value }
    }
    await props.repository.save(pending)
    announceDataChange('quick-notes')
    notifications.success(t('Заметка сохранена в разделе «Быстрые заметки».'))
    emit('close')
  } catch (reason) {
    error.value = reason instanceof QuickNotesFullError
      ? t('Список заполнен. Перенесите часть заметок в проекты или удалите ненужные.')
      : t('Не удалось подтвердить сохранение заметки. Повторите попытку.')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <dialog ref="dialog" class="quick-note-modal" :aria-label="t('Быстрая заметка')" @cancel.prevent="close" @keydown.stop>
    <form class="quick-note-form" @submit.prevent="submit">
      <h2>{{ t('Быстрая заметка') }}</h2>
      <textarea ref="input" v-model="content" rows="6" :aria-label="t('Текст заметки')" :placeholder="t('Текст заметки')"
        :aria-invalid="tooLong" :disabled="busy" @keydown.ctrl.enter.prevent="submit" @keydown.meta.enter.prevent="submit" />
      <p v-if="tooLong" role="alert">{{ content.length }} / {{ QUICK_NOTE_MAX_LENGTH }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <footer>
        <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="close">{{ t('Отмена') }}</button>
        <button class="nf-button" type="submit" :disabled="busy || !content.trim() || tooLong" :aria-busy="busy"
          aria-keyshortcuts="Control+Enter Meta+Enter">{{ t('Сохранить') }} <kbd aria-hidden="true">{{ saveShortcut }}</kbd></button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.quick-note-modal {
  position: fixed;
  inset: 0;
  margin: auto;
  padding: 0;
  width: min(34rem, calc(100vw - 2rem));
  max-height: calc(100dvh - 2rem);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface);
  box-shadow: 0 18px 58px rgb(11 19 41 / 25%);
}
.quick-note-modal::backdrop { background: rgb(14 30 59 / 42%); }
.quick-note-form { display: grid; gap: var(--nf-space-4); padding: var(--nf-space-5); color: var(--nf-color-text); overflow: auto; }
.quick-note-form h2 { margin: 0; font-family: var(--nf-font-serif); font-size: 1.6rem; }
.quick-note-form textarea { width: 100%; padding: var(--nf-space-3); resize: vertical; min-height: 7rem; border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface-raised); color: inherit; line-height: 1.5; }
.quick-note-form p { margin: 0; color: var(--nf-color-danger); }
.quick-note-form footer { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--nf-space-2); }
.quick-note-form kbd { font: 500 .75rem var(--nf-font-sans); }
@media (max-width: 30rem), (pointer: coarse) {
  .quick-note-form kbd { display: none; }
}
</style>
