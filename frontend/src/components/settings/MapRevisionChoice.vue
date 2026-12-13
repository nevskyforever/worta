<script setup lang="ts">
import { ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import { mapCards } from '@/platform/web/mapNotes'
import type { BrowserProjectMap } from '@/platform/web/mapApply'
import type { JsonObject, MindMapResponse } from '@/types/notes'
import MindMapEditor from '@/components/notes/MindMapEditor.vue'
import { NOTE_COLORS } from '@/components/notes/noteColors'

const props = defineProps<{
  maps: BrowserProjectMap[]
  stages: { id: string; name: string }[]
  project: string
  busy: boolean
}>()
const emit = defineEmits<{ choose: [local: boolean] }>()
const t = useLocaleStore().translate
const root = ref<HTMLElement | null>(null)
const expanded = ref<string | null>(null)
defineExpose({ focus: () => root.value?.focus() })
const readOnly = async (): Promise<never> => { throw new Error('read_only') }
function preview(map: BrowserProjectMap): MindMapResponse {
  return { project_id: map.project_id, stage_id: map.stage_id, read_only: true,
    data: map.data as JsonObject, combined: false, has_empty_completed_stage_map: false,
    name: props.stages.find(stage => stage.id === map.stage_id)?.name ?? props.project }
}
</script>

<template>
  <section ref="root" class="map-revision" tabindex="-1" role="alert">
    <strong>{{ t('Есть конфликт изменений') }}</strong>
    <p>{{ t('Сохранены полные версии карты и связанных заметок. Проверьте варианты и выберите нужный.') }}</p>
    <details v-for="map in maps" :key="map.event_id" :open="expanded === map.event_id"
      @toggle="($event.target as HTMLDetailsElement).open ? expanded = map.event_id : expanded === map.event_id && (expanded = null)">
      <summary>{{ t('Сохранённая версия') }} {{ map.revision }} — {{ preview(map).name }}</summary>
      <MindMapEditor v-if="expanded === map.event_id" :map="preview(map)" cloud secure-read-only :persist="readOnly" :import-x-mind="readOnly" />
      <article v-for="note in mapCards(map)" :key="note.id">
        <strong>{{ note.display_title }}</strong>
        <p>{{ note.content }}</p>
        <p>{{ t('Теги') }}: {{ note.tags.join(', ') }}</p>
        <p>{{ t('Цвет') }}: {{ t(NOTE_COLORS.find(c => c.value === note.color)?.label || 'Цвет') }}
          · {{ t('Закреплено') }}: {{ t(note.pinned ? 'Да' : 'Нет') }}
          · {{ t('В архиве') }}: {{ t(note.archived ? 'Да' : 'Нет') }}</p>
        <p>{{ t('Дата создания') }}: {{ note.created_at }}</p>
        <p v-for="row in note.checklist" :key="row.id">{{ row.checked ? '☑' : '☐' }} {{ row.text }}</p>
      </article>
    </details>
    <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="emit('choose',false)">{{ t('Использовать эту версию') }}</button>
    <button class="nf-button" type="button" :disabled="busy" @click="emit('choose',true)">{{ t('Оставить карту этого устройства') }}</button>
  </section>
</template>

<style scoped>
.map-revision { border: 1px solid var(--nf-color-primary); padding: var(--nf-space-3); border-radius: var(--nf-radius-sm); overflow-wrap: anywhere; min-width: 0; }
details { max-height: 55dvh; overflow: auto; margin-block: var(--nf-space-2); }
summary { cursor: pointer; }
article p { white-space: pre-wrap; margin: var(--nf-space-1); }
button { margin: var(--nf-space-1); }
</style>
