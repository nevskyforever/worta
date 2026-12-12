<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { closeCircleOutline, searchOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'
import type { ProjectSort, ProjectStatus } from '@/types/api'

const search = defineModel<string>('search', { required: true })
const status = defineModel<ProjectStatus | 'all'>('status', { required: true })
const sort = defineModel<ProjectSort>('sort', { required: true })
const t = useLocaleStore().translate
</script>

<template>
  <section class="project-toolbar" :aria-label="t('Поиск и фильтры проектов')">
    <label class="search-field" for="project-search">
      <span class="visually-hidden">{{ t('Поиск проектов') }}</span>
      <IonIcon :icon="searchOutline" aria-hidden="true" />
      <input
        id="project-search"
        v-model="search"
        type="search"
        :placeholder="t('Поиск по проектам и источникам')"
        autocomplete="off"
      />
      <button
        v-if="search"
        class="clear-search"
        type="button"
        :aria-label="t('Очистить поиск')"
        @click="search = ''"
      >
        <IonIcon :icon="closeCircleOutline" aria-hidden="true" />
      </button>
    </label>

    <label class="toolbar-select" for="project-status-filter">
      <span>{{ t('Статус') }}</span>
      <select id="project-status-filter" v-model="status">
        <option value="all">{{ t('Все проекты') }}</option>
        <option value="активен">{{ t('Активные') }}</option>
        <option value="в архиве">{{ t('В архиве') }}</option>
        <option value="завершен">{{ t('Завершённые') }}</option>
      </select>
    </label>

    <label class="toolbar-select" for="project-sort">
      <span>{{ t('Сортировка') }}</span>
      <select id="project-sort" v-model="sort">
        <option value="manual">{{ t('Свободный порядок') }}</option>
        <option value="progress">{{ t('По прогрессу') }}</option>
        <option value="updated">{{ t('Недавно изменённые') }}</option>
        <option value="deadline">{{ t('По сроку') }}</option>
        <option value="name">{{ t('По названию') }}</option>
      </select>
    </label>
  </section>
</template>

<style scoped src="./project-catalog.css"></style>
