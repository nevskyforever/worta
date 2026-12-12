<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { openOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'

defineProps<{ name: string; icon: string; cover?: string | null; staged: boolean; count: number; separate?: boolean }>()
defineEmits<{ open: []; separate: [] }>()
const t = useLocaleStore().translate
</script>

<template>
  <article class="resource-tile">
    <img v-if="cover" :src="cover" alt="" />
    <div v-else class="resource-tile__placeholder"><IonIcon :icon="icon" aria-hidden="true" /></div>
    <div class="resource-tile__body">
      <h2>{{ name }}</h2>
      <p>{{ staged ? `${t(name === 'Общий проект' ? 'Источников' : 'Этапов')}: ${count}` : t('Весь проект') }}</p>
      <div>
        <button class="nf-button" type="button" @click="$emit('open')">{{ t('Открыть здесь') }}</button>
        <button v-if="separate" class="nf-button nf-button--secondary" type="button" @click="$emit('separate')">
          <IonIcon :icon="openOutline" aria-hidden="true" />{{ t('В отдельном окне') }}
        </button>
      </div>
    </div>
  </article>
</template>

<style scoped>
.resource-tile { display: grid; grid-template-columns: 6.25rem minmax(0, 1fr); overflow: hidden; border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); background: var(--nf-color-surface); box-shadow: var(--nf-shadow-card); }
.resource-tile > img, .resource-tile__placeholder { width: 6.25rem; height: 100%; min-height: 10rem; object-fit: cover; background: var(--nf-color-primary-soft); }
.resource-tile__placeholder { display: grid; place-items: center; color: var(--nf-color-primary); font-size: 2rem; }
.resource-tile__body { display: flex; min-width: 0; padding: var(--nf-space-4); flex-direction: column; }
.resource-tile h2 { overflow-wrap: anywhere; margin: 0; font-family: var(--nf-font-serif); font-size: 1.25rem; }
.resource-tile p { margin: var(--nf-space-2) 0 var(--nf-space-4); color: var(--nf-color-text-muted); font-size: .8rem; }
.resource-tile__body > div { display: grid; gap: var(--nf-space-2); margin-top: auto; }
.resource-tile .nf-button { min-height: 2.45rem; padding: .45rem .65rem; font-size: .78rem; }
@media (max-width: 30rem) { .resource-tile { grid-template-columns: 1fr; } .resource-tile > img, .resource-tile__placeholder { width: 100%; height: 8rem; min-height: 0; } }
</style>
