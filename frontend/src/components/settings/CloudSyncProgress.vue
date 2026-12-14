<script setup lang="ts">
import { computed } from 'vue'
import { gameStep, syncActivity } from '@/cloud/syncActivity'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'

const cloud = useCloudSessionStore()
const t = useLocaleStore().translate
const currentProject = computed(() => {
  if (!cloud.syncingAll || !cloud.syncProgress.project) return ''
  return cloud.syncProgress.projectName || t('Проект')
})
const activity = computed(() => {
  if (cloud.syncingAll && cloud.syncProgress.phase !== 'Подтверждение') return t(cloud.syncProgress.phase)
  const resource = syncActivity.value.stage.split('_')[1]
  const labels: Record<string, string> = { notes: 'Заметки', content: 'Заметки', metadata: 'Параметры проекта',
    structure: 'Этапы', catalog: 'Список проектов', maps: 'Карты', game: 'Синхронизация игрового прогресса',
    progress: 'Прогресс', documents: 'Тексты' }
  return t(labels[resource ?? ''] ?? (cloud.syncingAll ? cloud.syncProgress.phase : 'Синхронизация'))
})
</script>

<template>
  <div class="exchange" data-testid="sync-progress">
    <strong v-if="currentProject">{{ currentProject }} · {{ cloud.syncProgress.project }}/{{ cloud.syncProgress.count }}</strong>
    <span>{{ activity }}<template v-if="syncActivity.stage==='upload_game' && gameStep.total"> · {{ gameStep.done }}/{{ gameStep.total }}</template></span>
    <progress :aria-label="t('Синхронизация')" :max="cloud.syncProgress.total || 1"
      :value="cloud.syncingAll && cloud.syncProgress.total ? cloud.syncProgress.step : undefined" />
  </div>
</template>

<style scoped>
.exchange { flex: 1; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; font-variant-numeric: tabular-nums; }
.exchange strong { overflow-wrap: anywhere; color: var(--nf-color-text); }
.exchange progress { width: 100%; height: .75rem; accent-color: var(--nf-color-primary, #4563eb); }
</style>
