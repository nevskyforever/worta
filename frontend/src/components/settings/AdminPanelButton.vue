<script setup lang="ts">
import { openExternalUrl } from '@/platform/runtime'
import { useLocaleStore } from '@/stores/locale'

const t = useLocaleStore().translate
</script>

<template>
  <button type="button" class="nf-button nf-button--secondary" data-testid="admin-panel"
    @click="openExternalUrl('https://app.worta.ru/admin')">{{ t('Администрирование') }}</button>
</template>
