<script lang="ts">
import type { ProjectMetadata } from '@/cloud/projectMetadataCodec'

export const fields: Array<{ key: keyof ProjectMetadata; label: string; kind: 'string' | 'number' | 'boolean' | 'nullable' }> = [
  { key: 'name', label: 'Название', kind: 'string' },
  { key: 'goal', label: 'Цель', kind: 'number' },
  { key: 'infinite', label: 'Бесконечный проект', kind: 'boolean' },
  { key: 'unit', label: 'Единица прогресса', kind: 'string' },
  { key: 'deadline', label: 'Дедлайн', kind: 'nullable' },
  { key: 'status', label: 'Статус', kind: 'string' },
  { key: 'personal_goal', label: 'Личная цель', kind: 'number' },
  { key: 'auto_freeze', label: 'Автозаморозка', kind: 'boolean' },
  { key: 'streak_enabled', label: 'Серия', kind: 'boolean' },
  { key: 'work_method', label: 'Метод работы', kind: 'string' },
  { key: 'stages_enabled', label: 'Этапы', kind: 'boolean' },
  { key: 'combine_stage_mindmaps', label: 'Объединение карт этапов', kind: 'boolean' },
]
</script>

<script setup lang="ts">
import { computed } from 'vue'
import { useLocaleStore } from '@/stores/locale'

const props = defineProps<{ metadata: ProjectMetadata | import('@/cloud/stageCodec').StagePortable }>()
const visible = computed(() => fields.filter(field => Object.hasOwn(props.metadata, field.key)))
const value = (key: keyof ProjectMetadata) => {
  const metadata: Partial<ProjectMetadata> = props.metadata
  return metadata[key]
}
const t = useLocaleStore().translate

function display(value: ProjectMetadata[keyof ProjectMetadata]): string {
  if (typeof value === 'boolean') return t(value ? 'Да' : 'Нет')
  if (value === null) return '—'
  if (value === 'активен' || value === 'в архиве' || value === 'завершен') return t(value)
  const names: Record<string, string> = { manual: 'Вручную', sync: 'Синхронизация', app: 'В приложении', symbols: 'Символы', A4: 'Листы A4', author_list: 'Авторские листы', ficbook_pages: 'Страницы Ficbook' }
  return typeof value === 'string' && names[value] ? t(names[value]) : String(value)
}
</script>

<template>
  <dl>
    <template v-for="field in visible" :key="field.key">
      <dt>{{ t(field.label) }}</dt>
      <dd>{{ field.key === 'name' ? metadata.name : display(value(field.key)) }}</dd>
    </template>
  </dl>
</template>

<style scoped>
dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: .3rem 1rem; overflow-wrap: anywhere; }
dd { margin: 0; }
@media (max-width: 32rem) {
  dl { grid-template-columns: minmax(0, 1fr); }
  dt { font-weight: 600; }
}
</style>
