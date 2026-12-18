<script setup lang="ts">
import { IonIcon, IonSpinner } from '@ionic/vue'
import { addOutline, folderOpenOutline, refreshOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'

withDefaults(defineProps<{
  headingId?: string
  phone?: boolean
  localSyncAvailable?: boolean
  syncAllRunning?: boolean
  syncDisabled?: boolean
  allowCreate?: boolean
  allowFolder?: boolean
  creating?: boolean
  savingFolder?: boolean
}>(), { allowCreate: true, allowFolder: true })
const emit = defineEmits<{ create: [], folder: [], sync: [] }>()
const t = useLocaleStore().translate
</script>

<template>
  <header class="page-header" :class="{ phone }">
    <div>
      <p class="page-eyebrow">{{ t('Рабочее пространство') }}</p>
      <h1 :id="headingId">{{ t('Проекты') }}</h1>
      <p class="page-introduction">
        {{ t('Следите за рукописями, целями и ритмом работы в одном месте.') }}
      </p>
    </div>
    <div class="page-header__actions">
      <slot name="notifications" />
      <button
        v-if="localSyncAvailable"
        class="nf-button nf-button--secondary sync-all-button"
        type="button"
        :disabled="syncDisabled || syncAllRunning"
        :aria-busy="syncAllRunning"
        @click="emit('sync')"
      >
        <IonSpinner v-if="syncAllRunning" name="crescent" aria-hidden="true" />
        <IonIcon v-else :icon="refreshOutline" aria-hidden="true" />
        {{ t('Синхронизировать все') }}
      </button>
      <button class="nf-button create-project-button" type="button" v-if="allowCreate" data-testid="new-project" :disabled="creating" @click="emit('create')">
        <IonIcon :icon="addOutline" aria-hidden="true" />
        {{ t('Новый проект') }}
      </button>
      <button class="nf-button nf-button--secondary" type="button" v-if="allowFolder" data-testid="new-folder" :disabled="savingFolder" @click="emit('folder')">
        <IonIcon v-if="phone" :icon="folderOpenOutline" aria-hidden="true" />
        {{ t('Новая папка') }}
      </button>
    </div>
  </header>
</template>

<style scoped>
.page-header {
  display: flex;
  gap: var(--nf-space-6);
  align-items: flex-end;
  justify-content: space-between;
}

.page-header__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nf-space-2);
  align-items: center;
  justify-content: flex-end;
}

.sync-all-button {
  min-width: max-content;
}

.sync-all-button ion-icon,
.sync-all-button ion-spinner {
  font-size: 1.1rem;
}

.page-eyebrow {
  margin: 0 0 var(--nf-space-2);
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.page-header h1 {
  margin: 0;
  color: var(--nf-color-text);
  font-family: var(--nf-font-serif);
  font-size: clamp(1.8rem, 3.5vw, 2.75rem);
  font-weight: 650;
  letter-spacing: -0.04em;
  line-height: 0.98;
}

.page-introduction {
  max-width: 38rem;
  margin: var(--nf-space-3) 0 0;
  color: var(--nf-color-text-muted);
  font-size: clamp(0.95rem, 1.5vw, 1.08rem);
  line-height: 1.55;
}

.create-project-button {
  min-width: max-content;
}

.create-project-button ion-icon {
  font-size: 1.15rem;
}


@media (max-width: 48rem) {
  .page-header {
    align-items: flex-start;
  }

  .page-header__actions {
    flex-direction: column-reverse;
    align-items: stretch;
  }

  .create-project-button {
    width: 3rem;
    min-width: 3rem;
    padding: 0;
    font-size: 0;
  }

  .create-project-button ion-icon {
    font-size: 1.35rem;
  }

  .sync-all-button {
    width: 3rem;
    min-width: 3rem;
    padding: 0;
    font-size: 0;
  }

  .sync-all-button ion-icon,
  .sync-all-button ion-spinner {
    font-size: 1.25rem;
  }
}
.page-header.phone { align-items: center; gap: .5rem; flex-wrap: wrap; }
.phone > div:first-child { min-width: 0; flex: 1; }
.phone h1 { font-size: clamp(1.2rem, 6.8vw, 1.8rem); line-height: 1.1; overflow-wrap: anywhere; }
.phone .page-eyebrow, .phone .page-introduction { display: none; }
.phone .page-header__actions { flex-direction: row-reverse; flex-wrap: nowrap; align-items: center; gap: .4rem; }
.phone .nf-button { width: 2.75rem; min-width: 2.75rem; height: 2.75rem; gap: 0; padding: 0; font-size: 0; }
.phone .nf-button ion-icon { font-size: 1.35rem; }
</style>
