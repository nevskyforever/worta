<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'

const t = useLocaleStore().translate
const emit = defineEmits<{ choose: [keepEdits: boolean] }>()
const summary = ref<HTMLElement | null>(null)
onMounted(() => summary.value?.focus())
</script>

<template>
  <div ref="summary" class="workspace-form-error project-revision" role="alert" tabindex="-1">
    <p>{{ t('Настройки изменились на сервере. Можно загрузить их или перенести свои правки и проверить перед сохранением.') }}</p>
    <slot />
    <button type="button" class="nf-button nf-button--secondary" @click="emit('choose', false)">{{ t('Загрузить настройки сервера') }}</button>
    <button type="button" class="nf-button" @click="emit('choose', true)">{{ t('Перенести мои правки') }}</button>
  </div>
</template>
