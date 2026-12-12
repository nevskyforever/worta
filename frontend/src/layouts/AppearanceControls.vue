<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { contrastOutline, languageOutline } from 'ionicons/icons'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import { useThemeStore } from '@/stores/theme'

defineProps<{ savingPreference: boolean; preferenceError: string | null; themeLabel: string }>()
defineEmits<{ language: [event: Event]; theme: [event: Event] }>()
const locale = useLocaleStore()
const theme = useThemeStore()
const t = locale.translate
</script>

<template>
  <label class="compact-select">
    <IonIcon :icon="languageOutline" aria-hidden="true" />
    <span class="visually-hidden">{{ t('Язык интерфейса') }}</span>
    <select
      :value="locale.language"
      :aria-label="t('Язык интерфейса')"
      :disabled="savingPreference"
      :aria-busy="savingPreference"
      @change="$emit('language', $event)"
    >
      <option
        v-for="language in SUPPORTED_LANGUAGES"
        :key="language.code"
        :value="language.code"
      >
        {{ language.displayName }}
      </option>
    </select>
  </label>

  <label class="compact-select">
    <IonIcon :icon="contrastOutline" aria-hidden="true" />
    <span class="visually-hidden">{{ t('Тема') }}</span>
    <select
      :value="theme.preference"
      :aria-label="t('Тема')"
      :disabled="savingPreference"
      :aria-busy="savingPreference"
      @change="$emit('theme', $event)"
    >
      <option value="system">{{ t('Системная') }}</option>
      <option value="light">{{ t('Светлая') }}</option>
      <option value="dark">{{ t('Тёмная') }}</option>
    </select>
  </label>
  <p class="theme-summary">{{ themeLabel }}</p>
  <p v-if="preferenceError" class="preference-error" role="alert">
    {{ preferenceError }}
  </p>
</template>

<style scoped>
.preference-error {
  margin: var(--nf-space-1) var(--nf-space-2) 0;
  color: var(--nf-color-danger);
  font-size: 0.75rem;
  line-height: 1.35;
}
</style>
