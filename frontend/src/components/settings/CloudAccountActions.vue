<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'

defineProps<{ busy: boolean; refreshing?: boolean; hideRefresh?: boolean }>()
defineEmits<{ refresh: []; lock: []; logout: [] }>()
const t = useLocaleStore().translate
</script>
<template>
  <div class="cloud-sync-card__actions">
    <slot />
    <button v-if="!hideRefresh" class="nf-button nf-button--secondary" type="button" :disabled="busy || refreshing" data-testid="cloud-account-refresh" @click="$emit('refresh')">{{ t('Обновить состояние проектов') }}</button>
    <button class="nf-button nf-button--secondary" type="button" :disabled="busy" data-testid="cloud-account-lock" @click="$emit('lock')">{{ t('Заблокировать ключ') }}</button>
    <button class="nf-button nf-button--secondary" type="button" :disabled="busy" @click="$emit('logout')">{{ t('Выйти из аккаунта') }}</button>
  </div>
</template>
<style scoped>
.cloud-sync-card__actions { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); align-items: center; }
</style>
