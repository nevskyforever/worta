<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { addOutline, alertCircleOutline, folderOpenOutline, searchOutline } from 'ionicons/icons'
import StatePanel from '@/components/ui/StatePanel.vue'
import { useLocaleStore } from '@/stores/locale'

defineProps<{
  count: number
  loading: boolean
  error?: string | null
  hasFilters: boolean
  hasFolders?: boolean
  unavailable?: string
}>()
defineEmits<{ create: [], reset: [], retry: [] }>()
const t = useLocaleStore().translate
</script>

<template>
  <p class="results-summary" aria-live="polite">{{ loading || error ? '' : t('Найдено проектов: {count}', { count }) }}</p>

  <StatePanel
    v-if="loading && count === 0"
    :title="t('Загружаем проекты')"
    :message="t('Собираем актуальные данные вашего рабочего пространства.')"
    loading
  />

  <StatePanel
    v-else-if="error"
    :title="t('Не удалось загрузить проекты')"
    :message="error"
    :icon="alertCircleOutline"
  >
    <button class="nf-button" type="button" @click="$emit('retry')">
      {{ t('Повторить') }}
    </button>
  </StatePanel>

  <StatePanel
    v-else-if="count === 0 && hasFilters"
    :title="t('Ничего не найдено')"
    :message="t('Попробуйте изменить запрос или сбросить фильтры.')"
    :icon="searchOutline"
  >
    <button class="nf-button nf-button--secondary" type="button" @click="$emit('reset')">
      {{ t('Сбросить фильтры') }}
    </button>
  </StatePanel>

  <StatePanel
    v-else-if="count === 0 && !hasFolders && !unavailable"
    :title="t('Здесь появятся ваши истории')"
    :message="t('Создайте первый проект, задайте цель и начните фиксировать прогресс.')"
    :icon="folderOpenOutline"
  >
    <button class="nf-button" type="button" @click="$emit('create')">
      <IonIcon :icon="addOutline" aria-hidden="true" />
      {{ t('Создать первый проект') }}
    </button>
  </StatePanel>
  <StatePanel v-else-if="count === 0 && !hasFolders && unavailable" :title="unavailable" />
  <slot v-else />
</template>

<style scoped>
.results-summary {
  min-height: 1.25rem;
  margin: var(--nf-space-4) var(--nf-space-1) var(--nf-space-3);
  color: var(--nf-color-text-muted);
  font-size: 0.8rem;
}
</style>
