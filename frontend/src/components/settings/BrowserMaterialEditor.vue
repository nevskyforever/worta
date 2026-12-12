<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import type { MaterialEdit } from '@/platform/web/materialAuthor'
import type { TiptapDocument } from '@/types/documents'

const NFDocumentEditor = defineAsyncComponent(() => import('@/components/documents/editor/NFDocumentEditor.vue'))
const props = defineProps<{ inline?: boolean; initial: MaterialEdit; saving: boolean; failed: boolean }>()
const emit = defineEmits<{ save: [value: MaterialEdit]; cancel: []; changed: [] }>()
const t = useLocaleStore().translate
const draft = ref<MaterialEdit>(JSON.parse(JSON.stringify(props.initial)))

function addItem() {
  if (draft.value.kind === 'note') draft.value.checklist.push({ id: crypto.randomUUID(), text: '', checked: false })
}
function updateTags(event: Event) {
  if (draft.value.kind === 'note') draft.value.tags = [...new Set((event.target as HTMLInputElement).value
    .split(',').map(tag => tag.trim()).filter(Boolean))]
}
function update(content: TiptapDocument) {
  if (draft.value.kind === 'document') { draft.value.content = content; emit('changed') }
}
function save() {
  if (!props.saving) emit('save', JSON.parse(JSON.stringify(draft.value)))
}
</script>

<template>
  <section :data-event-id="initial.eventId" class="material-editor" data-testid="material-editor" @keydown.ctrl.s.prevent="save" @keydown.meta.s.prevent="save">
    <div class="material-fields" :inert="saving">
      <template v-if="draft.kind === 'document'">
        <label>{{ t('Название') }} <input v-model="draft.title" @input="emit('changed')" maxlength="4096" /></label>
        <NFDocumentEditor cloud :initial-content="draft.content as TiptapDocument" :translate="t" @update="update" />
      </template>
      <template v-else-if="draft.kind === 'note'">
        <label>{{ t('Название') }} <input v-model="draft.title" /></label>
        <label><input v-model="draft.pinned" type="checkbox" /> {{ t('Закрепить заметку') }}</label>
        <label>{{ t('Теги через запятую') }} <input :value="draft.tags.join(', ')" @change="updateTags" /></label>
        <div v-for="(item, index) in draft.checklist" :key="item.id" class="branch">
          <input v-model="item.checked" type="checkbox" :aria-label="item.text || t('Добавить пункт')" />
          <input v-model="item.text" :aria-label="t('Текст')" />
          <button type="button" class="nf-button nf-button--secondary" @click="draft.checklist.splice(index, 1)">{{ t('Удалить пункт') }}</button>
        </div>
        <button type="button" data-testid="add-item" class="nf-button nf-button--secondary" @click="addItem">+ {{ t('Добавить пункт') }}</button>
        <label>{{ t('Текст') }} <textarea v-model="draft.content" rows="12" /></label>
      </template>
    </div>
    <p v-if="failed" role="alert">{{ t('Не удалось сохранить изменения.') }}</p>
    <div class="branch">
      <button class="nf-button" type="button" data-testid="material-save" :disabled="saving" @click="save">
        {{ t(failed ? 'Повторить' : 'Сохранить') }}
      </button>
      <button v-if="!inline" class="nf-button nf-button--secondary" type="button" :disabled="saving" @click="emit('cancel')">{{ t('Отмена') }}</button>
    </div>
  </section>
</template>

<style scoped>
.material-editor, .material-fields { display: grid; min-width: 0; gap: var(--nf-space-3); }
.branch { display: flex; flex-wrap: wrap; align-items: center; gap: var(--nf-space-2); }
label:has(input:not([type="checkbox"])), label:has(textarea) { display: grid; gap: var(--nf-space-1); min-width: 0; }
textarea { resize: vertical; font: inherit; }
textarea, input:not([type="checkbox"]) { flex: 1; min-width: 0; padding: .6rem; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: .5rem; }
.material-fields :deep(.nf-document-editor) { height: 55vh; }
</style>
