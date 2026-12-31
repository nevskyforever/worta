<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { closeOutline, documentTextOutline, ellipsisHorizontal, gitBranchOutline, journalOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'

type Resource = 'texts' | 'notes' | 'maps'
const props = defineProps<{
  stages: readonly { id: string; name: string }[]
  textDisabled: boolean
}>()
const emit = defineEmits<{ open: [resource: Resource, stage?: string] }>()
const t = useLocaleStore().translate
const sheet = ref<HTMLDialogElement>()
const pending = ref<Resource | null>(null)
const shortcuts = [
  ['texts', 'Текст', documentTextOutline],
  ['notes', 'Заметки', journalOutline],
  ['maps', 'Карты', gitBranchOutline],
] as const

function choose(resource: Resource | null) {
  if (resource && (resource !== 'texts' || !props.stages.length)) return emit('open', resource)
  pending.value = resource
  void nextTick(() => sheet.value?.showModal())
}
function selectStage(id: string) {
  sheet.value?.close()
  if (pending.value) emit('open', pending.value, id)
}
function closeAfterAction(event: MouseEvent) {
  const button = (event.target as Element).closest('button')
  if (button && !button.matches('[aria-haspopup]')) sheet.value?.close()
}
</script>

<template>
  <nav class="phone-actions" :aria-label="t('Действия проекта')">
    <button v-for="[key, label, icon] in shortcuts" :key="key" type="button" :data-panel="key"
      :disabled="key === 'texts' && textDisabled" @click="choose(key)">
      <IonIcon :icon="icon" aria-hidden="true" />{{ t(label) }}
    </button>
    <button type="button" aria-haspopup="dialog" @click="choose(null)">
      <IonIcon :icon="ellipsisHorizontal" />{{ t('Ещё') }}
    </button>
  </nav>
  <dialog ref="sheet" @close="pending = null" :aria-label="t(pending ? 'Выберите этап' : 'Действия проекта')" @click.self="sheet?.close()">
    <div class="sheet-body">
      <header>{{ t(pending ? 'Выберите этап' : 'Действия проекта') }}
        <button type="button" :aria-label="t('Закрыть')" @click="sheet?.close()"><IonIcon :icon="closeOutline" /></button>
      </header>
      <template v-if="pending">
        <button v-for="stage in stages" :key="stage.id" type="button" @click="selectStage(stage.id)">{{ stage.name }}</button>
      </template>
      <div v-else @click.capture="closeAfterAction"><slot /></div>
    </div>
  </dialog>
</template>

<style scoped>
.phone-actions { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-top: 1px solid var(--nf-color-border); padding-top: .6rem; }
button { background: transparent; color: var(--nf-color-text); font: inherit; border: 0; min-height: 2.75rem; overflow-wrap: anywhere; }
button:disabled { opacity: .45; }
.phone-actions button { display: grid; justify-items: center; align-content: start; gap: .3rem; padding: .2rem; font-size: .8rem; font-weight: 600; }
.phone-actions button + button { border-left: 1px solid var(--nf-color-border); }
ion-icon { font-size: 1.4rem; color: var(--nf-color-primary); }
dialog { position: fixed; inset: auto 0 0; width: 100%; max-width: 100%; max-height: 85dvh; margin: 0; padding: 0; border: 0; border-radius: 1.5rem 1.5rem 0 0; background: var(--nf-color-surface); color: var(--nf-color-text); overscroll-behavior: contain; }
dialog::backdrop { background: rgb(15 23 42 / 40%); }
.sheet-body { padding: .8rem 1.2rem calc(1rem + env(safe-area-inset-bottom)); }
header { display: flex; align-items: center; justify-content: space-between; font-size: 1.15rem; font-weight: 700; }
header button { width: 2.75rem; }
.sheet-body :deep(.project-actions) { display: flex; flex-direction: column; gap: 0; margin: 0; }
.sheet-body > button, .sheet-body :deep(.nf-button), .sheet-body :deep(.progress-share-menu__trigger) {
  display: flex; width: 100%; padding: .7rem .2rem; min-height: 3.2rem; align-items: center; gap: .8rem;
  justify-content: flex-start; margin: 0; text-align: left; font-size: 1rem; font-weight: 500;
  background: transparent; color: var(--nf-color-text); border: 0; border-radius: 0; border-top: 1px solid var(--nf-color-border);
}
.sheet-body :deep(.project-delete-button) { color: var(--nf-color-danger); }
.sheet-body :deep(.progress-share-menu) { order: 1; display: block; }
.sheet-body :deep(.nf-button:not([data-shortcut="edit"])) { order: 2; }
.sheet-body :deep(.progress-share-menu__list) { position: static; box-shadow: none; }
</style>
