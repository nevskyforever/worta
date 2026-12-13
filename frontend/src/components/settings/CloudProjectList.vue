<script setup lang="ts" generic="T extends { projectId: string; name: string | null; origin: 'local' | 'remote'; status: string }">
import { useLocaleStore } from '@/stores/locale'

defineProps<{ projects: readonly T[]; emptyMessage: string }>()
const t = useLocaleStore().translate
</script>

<template>
  <section class="cloud-sync-card__projects" :aria-label="t('Проекты облачной синхронизации')">
    <h3>{{ t('Проекты') }}</h3>
    <p v-if="projects.length === 0">{{ emptyMessage }}</p>
    <article v-for="project in projects" :key="project.projectId" class="cloud-project" :data-project-status="project.status">
      <div>
        <strong>{{ project.name ?? t('Облачный проект без названия на этом устройстве') }}</strong>
        <small v-if="project.origin === 'remote'">{{ t('Идентификатор') }}: {{ project.projectId }}</small>
      </div>
      <slot :project="project" />
    </article>
  </section>
</template>

<style scoped>
.cloud-sync-card__projects { display: grid; gap: var(--nf-space-3); }
.cloud-sync-card__projects h3 { margin: 0; }
.cloud-project { display: grid; min-width: 0; overflow-wrap: anywhere; gap: var(--nf-space-2); padding: var(--nf-space-3); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-2); }
.cloud-project > div:first-child { display: grid; gap: var(--nf-space-1); }
.cloud-project small { overflow-wrap: anywhere; color: var(--nf-color-text-muted); }
</style>
