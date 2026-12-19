<script setup lang="ts">
import { displayVersion } from '@/platform/displayVersion'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { cloudDownloadOutline, closeOutline } from 'ionicons/icons'

import { useLocaleStore } from '@/stores/locale'
import { useUpdaterStore } from '@/stores/updater'

const locale = useLocaleStore()
const updater = useUpdaterStore()
const t = locale.translate
</script>

<template>
  <aside
    v-if="updater.promptVisible"
    class="update-prompt"
    :class="{ 'update-prompt--with-notes': updater.status === 'available' && updater.releaseNotes }"
    role="dialog"
    aria-labelledby="update-prompt-title"
    aria-describedby="update-prompt-description"
    @keydown.stop
    @keydown.esc.prevent="updater.status === 'available' && updater.dismissPrompt()"
  >
    <header class="update-prompt__header">
      <IonIcon class="update-prompt__icon" :icon="cloudDownloadOutline" aria-hidden="true" />
      <div class="update-prompt__body">
        <h2 id="update-prompt-title">{{ t('Доступно обновление nfprogress').replace(/nfprogress/gi, 'worta') }}</h2>
        <p id="update-prompt-description" aria-live="polite">
          <template v-if="updater.status === 'available'">
            {{ t('Новая версия {version} готова к установке.', { version: displayVersion(updater.availableVersion, updater.releaseNotes) }) }}
          </template>
          <template v-else-if="updater.status === 'downloading'">
            {{ t('Загружаем обновление…') }}
            <span v-if="updater.progressPercent !== null">{{ updater.progressPercent }}%</span>
          </template>
          <template v-else-if="updater.status === 'installing'">
            {{ t('Проверяем подпись и подготавливаем установку…') }}
          </template>
          <template v-else>{{ t('Перезапускаем приложение…') }}</template>
        </p>
      </div>
      <button
        v-if="updater.status === 'available'"
        class="update-prompt__close"
        type="button"
        :aria-label="t('Отложить обновление')"
        @click="updater.dismissPrompt"
      >
        <IonIcon :icon="closeOutline" aria-hidden="true" />
      </button>
    </header>
    <div
      v-if="updater.status === 'available' && updater.releaseNotes"
      class="update-prompt__notes"
      role="region"
      :aria-label="t('Обновления приложения')"
      tabindex="0"
    >{{ updater.releaseNotes }}</div>
    <div
      v-if="updater.status === 'downloading'"
      class="update-prompt__progress"
      role="progressbar"
      :aria-label="t('Загрузка обновления')"
      :aria-valuenow="updater.progressPercent ?? undefined"
      aria-valuemin="0"
      aria-valuemax="100"
    >
      <span :style="{ width: `${updater.progressPercent ?? 8}%` }" />
    </div>
    <div v-if="updater.status === 'available'" class="update-prompt__actions">
      <button class="nf-button nf-button--secondary" type="button" @click="updater.dismissPrompt">
        {{ t('Позже') }}
      </button>
      <button class="nf-button" type="button" @click="updater.installUpdate">
        {{ t('Установить и перезапустить') }}
      </button>
    </div>
    <div v-else class="update-prompt__working">
      <IonSpinner name="crescent" aria-hidden="true" />
    </div>
  </aside>
</template>

<style scoped>
.update-prompt {
  --edge: clamp(var(--nf-space-2), 3vmin, var(--nf-space-4));
  --edge-x: max(var(--edge), env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px));
  --edge-y: max(var(--edge), env(safe-area-inset-top, 0px), env(safe-area-inset-bottom, 0px));

  position: fixed;
  z-index: 10020;
  top: 50vh;
  top: 50dvh;
  left: 50vw;
  transform: translate(-50%, -50%);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--nf-space-4);
  width: 42rem;
  max-width: calc(100vw - 2 * var(--edge-x));
  max-height: calc(100vh - 2 * var(--edge-y));
  max-height: calc(100dvh - 2 * var(--edge-y));
  padding: var(--nf-space-5);
  /* Keep the actions reachable even if the header alone outgrows a short window. */
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface-raised);
  box-shadow: var(--nf-shadow-card);
  color: var(--nf-color-text);
}

.update-prompt--with-notes {
  height: 29rem;
  grid-template-rows: auto minmax(3.5rem, 1fr) auto;
}

.update-prompt__header {
  display: flex;
  align-items: flex-start;
  gap: var(--nf-space-3);
}

.update-prompt__icon {
  flex: none;
  padding: var(--nf-space-2);
  border-radius: 50%;
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
  font-size: 1.4rem;
}

.update-prompt__body {
  flex: 1;
  min-width: 0;
}

.update-prompt h2 {
  margin: 0;
  font-size: 1.2rem;
  line-height: 1.25;
}

.update-prompt p {
  margin: var(--nf-space-1) 0 0;
  color: var(--nf-color-text-muted);
  font-size: 0.9rem;
  line-height: 1.45;
}

.update-prompt__notes {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: var(--nf-space-3);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-muted);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  user-select: text;
  -webkit-user-select: text;
}

.update-prompt__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--nf-space-2);
}

.update-prompt__actions .nf-button {
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

.update-prompt__progress {
  height: 0.35rem;
  overflow: hidden;
  border-radius: 999px;
  background: var(--nf-color-surface-muted);
}

.update-prompt__progress span {
  display: block;
  min-width: 8%;
  height: 100%;
  border-radius: inherit;
  background: var(--nf-color-primary);
  transition: width 180ms ease-out;
}

.update-prompt__working {
  display: flex;
  color: var(--nf-color-primary);
}

.update-prompt__close {
  display: grid;
  flex: none;
  width: 2.25rem;
  height: 2.25rem;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: var(--nf-radius-sm);
  background: transparent;
  color: var(--nf-color-text-muted);
  cursor: pointer;
}

.update-prompt__close:hover,
.update-prompt__close:focus-visible {
  background: var(--nf-color-surface-muted);
  color: var(--nf-color-text);
}

@media (max-width: 34rem), (max-height: 22rem) {
  .update-prompt {
    gap: var(--nf-space-2);
    padding: var(--nf-space-3);
  }

  .update-prompt__icon {
    display: none;
  }

  .update-prompt__actions {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
  }

  .update-prompt__actions .nf-button {
    padding-inline: var(--nf-space-2);
  }
}
</style>
