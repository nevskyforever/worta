<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
const emit = defineEmits<{ choose: [choice: 'existing' | 'new']; cancel: [] }>()
const t = useLocaleStore().translate
const dialog = ref<HTMLDialogElement | null>(null)
let previousFocus: HTMLElement | null = null
onMounted(() => {
  previousFocus = document.activeElement as HTMLElement | null
  if (dialog.value?.showModal) dialog.value.showModal()
  else dialog.value?.setAttribute('open', '')
})
onBeforeUnmount(() => { dialog.value?.close?.(); previousFocus?.focus() })
</script>
<template>
  <dialog ref="dialog" class="word-binding-dialog" :aria-label="t('Связать с файлом Word')" @cancel.prevent="emit('cancel')">
    <h2>{{ t('Связать с файлом Word') }}</h2>
    <div class="word-binding-dialog__actions">
      <button autofocus class="nf-button" type="button" data-action="existing-word" @click="emit('choose', 'existing')">{{ t('Переподключить существующий Word-файл') }}</button>
      <button class="nf-button" type="button" data-action="create-word" @click="emit('choose', 'new')">{{ t('Создать') }} Word</button>
      <button class="nf-button nf-button--secondary" type="button" @click="emit('cancel')">{{ t('Отмена') }}</button>
    </div>
  </dialog>
</template>
<style scoped>
.word-binding-dialog { width: min(30rem, calc(100vw - 2rem)); padding: 1.5rem; border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); color: var(--nf-color-text); background: var(--nf-color-surface); }
.word-binding-dialog::backdrop { background: rgb(0 0 0 / 45%); }
.word-binding-dialog h2 { margin: 0 0 1rem; }
.word-binding-dialog__actions { display: flex; flex-direction: column; gap: .75rem; }
</style>
