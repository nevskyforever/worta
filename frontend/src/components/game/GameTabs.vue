<script setup lang="ts">
import { useLocaleStore } from '@/stores/locale'
import { gameTabs, type GameTab } from './gameTab'

defineProps<{ modelValue: GameTab }>()
const emit = defineEmits<{ 'update:modelValue': [value: GameTab] }>()
const t = useLocaleStore().translate
</script>

<template>
  <nav class="game-tabs" role="tablist" :aria-label="t('Разделы игрового режима')">
    <button
      v-for="item in gameTabs"
      :key="item.key"
      :id="`game-tab-${item.key}`"
      type="button"
      role="tab"
      :aria-selected="modelValue === item.key"
      :aria-controls="`game-panel-${item.key}`"
      :class="{ active: modelValue === item.key }"
      :data-game-tab="item.key"
      @click="emit('update:modelValue', item.key)"
    >
      {{ t(item.label) }}
    </button>
  </nav>
</template>

<style scoped src="./game-tabs.css"></style>
