<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { closeCircleOutline, searchOutline, optionsOutline, swapVerticalOutline, gridOutline, listOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'
import type { ProjectSort, ProjectStatus } from '@/types/api'

const search = defineModel<string>('search', { required: true })
const status = defineModel<ProjectStatus | 'all'>('status', { required: true })
const sort = defineModel<ProjectSort>('sort', { required: true })
defineProps<{ phone?: boolean; compact?: boolean }>()
defineEmits<{ toggleLayout: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const layoutLabels = {
  ru: ['Крупные обложки', 'Компактный список'], en: ['Large covers', 'Compact list'],
  de: ['Große Cover', 'Kompakte Liste'], fr: ['Grandes couvertures', 'Liste compacte'],
  es: ['Portadas grandes', 'Lista compacta'], pt_BR: ['Capas grandes', 'Lista compacta'],
}
</script>

<template>
  <section class="project-toolbar" :class="{ phone }" :aria-label="t('Поиск и фильтры проектов')">
    <label class="search-field" for="project-search">
      <span class="visually-hidden">{{ t('Поиск по проектам и этапам') }}</span>
      <IonIcon :icon="searchOutline" aria-hidden="true" />
      <input
        id="project-search"
        v-model="search"
        type="search"
        :placeholder="t(phone ? 'Поиск' : 'Поиск по проектам и этапам')"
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
      <IonIcon v-if="phone" :icon="optionsOutline" :class="{ active: status !== 'all' }" aria-hidden="true" />
      <span>{{ t('Статус') }}</span>
      <select id="project-status-filter" v-model="status">
        <option value="all">{{ t('Все проекты') }}</option>
        <option value="активен">{{ t('Активные') }}</option>
        <option value="в архиве">{{ t('В архиве') }}</option>
        <option value="завершен">{{ t('Завершённые') }}</option>
      </select>
    </label>

    <label class="toolbar-select" for="project-sort">
      <IonIcon v-if="phone" :icon="swapVerticalOutline" :class="{ active: sort !== 'manual' }" aria-hidden="true" />
      <span>{{ t('Сортировка') }}</span>
      <select id="project-sort" v-model="sort">
        <option value="manual">{{ t('Свободный порядок') }}</option>
        <option value="progress">{{ t('По прогрессу') }}</option>
        <option value="updated">{{ t('Недавно изменённые') }}</option>
        <option value="deadline">{{ t('По сроку') }}</option>
        <option value="name">{{ t('По названию') }}</option>
      </select>
    </label>
    <button v-if="phone" type="button" class="view-switch"
      :aria-label="layoutLabels[locale.language][compact ? 0 : 1]" @click="$emit('toggleLayout')">
      <IonIcon :icon="compact ? gridOutline : listOutline" aria-hidden="true" />
    </button>
  </section>
</template>

<style scoped src="./project-catalog.css"></style>

<style scoped>
.project-toolbar.phone {
  grid-template-columns: minmax(0, 1fr) repeat(3, 2.75rem);
  align-items: stretch;
  gap: .4rem;
  margin-top: .75rem;
  padding: 0;
  border: 0;
  background: transparent;
}
.phone .search-field, .phone .toolbar-select, .phone .view-switch {
  position: relative;
  grid-column: auto;
  min-width: 0;
  min-height: 2.75rem;
  padding: 0;
  background: var(--nf-color-surface);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  color: var(--nf-color-text);
}
.phone .search-field { padding-inline: .5rem; gap: .3rem; }
.phone .search-field input { font-size: 1rem; min-width: 0; min-height: 0; height: 100%; }
.phone .toolbar-select, .phone .view-switch { display: grid; place-items: center; font-size: 1.25rem; }
.phone .toolbar-select span { position: absolute; clip-path: inset(50%); }
.phone .toolbar-select select { position: absolute; inset: 0; width: 100%; height: 100%; min-height: 0; opacity: 0; font-size: 1rem; }
.phone .toolbar-select:focus-within { outline: 2px solid var(--nf-color-primary); }
.phone .active, .phone .view-switch { color: var(--nf-color-primary); }
</style>
