<script setup lang="ts">
import { computed } from 'vue'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'

const props = defineProps<{ indeterminate?: boolean }>()
const cloud = useCloudSessionStore()
const locale = useLocaleStore()
const t = locale.translate
const percentFormatter = computed(() => new Intl.NumberFormat(locale.localeTag, { style: 'percent' }))

// Native file reads and the initial exchange have no known total. Never
// report a completed sync before the final server checks have passed.
const progress = computed(() => {
  const { step, total } = cloud.syncProgress
  if (props.indeterminate || !cloud.syncingAll || !total || !step) return
  const complete = Math.min(step, total - 1)
  const percent = Math.floor(100 * complete / total)
  return { complete, total, label: percentFormatter.value.format(percent / 100) }
})
</script>

<template>
  <div class="exchange" data-testid="sync-progress">
    <strong>{{ t('Синхронизация выполняется') }}</strong>
    <span v-if="progress" aria-hidden="true">{{ progress.label }}</span>
    <progress :aria-label="t('Синхронизация')" :max="progress?.total || 1" :value="progress?.complete" />
  </div>
</template>

<style scoped>
.exchange { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; font-variant-numeric: tabular-nums; }
.exchange strong { overflow-wrap: anywhere; color: var(--nf-color-text); }
.exchange progress { width: 100%; height: .75rem; accent-color: var(--nf-color-primary, #4563eb); }
</style>
