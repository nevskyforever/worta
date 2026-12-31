<script setup lang="ts">
import { computed } from 'vue'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'

const props = defineProps<{ indeterminate?: boolean }>()
const cloud = useCloudSessionStore()
const locale = useLocaleStore()
const t = locale.translate
const percentFormatter = computed(() => new Intl.NumberFormat(locale.localeTag, { style: 'percent' }))

// The same component is used while checking local files and refreshing the
// project list. A background cloud operation must not replace those phases.
const history = computed(() => {
  if (props.indeterminate || !cloud.authenticated || !cloud.hasProvisionedKey
    || ['key_locked', 'logged_out', 'legal_required', 'provisioning'].includes(cloud.status)) return null
  return cloud.bindingProgress
})
const detail = computed(() => {
  switch (history.value?.state) {
    case 'checking': return t('Проверяем связь с облачными проектами.')
    case 'applying': return t('Применяем изменения.')
    case 'waiting': return t('Синхронизация продолжится автоматически.')
    case 'offline': return t('Нет связи с сервером. Повторим попытку автоматически.')
    case 'initializing': return t('Первоначальное подключение удалённого проекта выполняется на другом устройстве.')
    default: return null
  }
})

// A confirmed history can reach its own total while the full exchange is
// still running. Unknown counts must not fall back to the exchange step count.
const progress = computed(() => {
  if (props.indeterminate) return
  if (history.value) {
    const { confirmed, total } = history.value
    if (confirmed === null || total === null || !Number.isSafeInteger(confirmed) || !Number.isSafeInteger(total)
      || total <= 0 || confirmed < 0 || confirmed > total) return
    return { complete: confirmed, total }
  }
  const { step, total } = cloud.syncProgress
  if (!cloud.syncingAll || !total || !step) return
  return { complete: Math.min(step, total - 1), total }
})
const percentage = computed(() => {
  if (!progress.value) return
  const { complete, total } = progress.value
  const percent = complete === total ? 100 : Math.min(99, Math.floor(100 * complete / total))
  return percentFormatter.value.format(percent / 100)
})
const confirmedText = computed(() => history.value && progress.value
  ? t('Подтверждено {confirmed} из {total}', {
    confirmed: locale.formatNumber(progress.value.complete, 0), total: locale.formatNumber(progress.value.total, 0),
  }) : undefined)
</script>

<template>
  <div class="exchange" data-testid="sync-progress">
    <strong>{{ history ? t('История изменений') : t('Синхронизация выполняется') }}</strong>
    <span v-if="percentage" class="exchange__percent" aria-hidden="true">{{ percentage }}</span>
    <progress
      :aria-label="history ? t('История изменений') : t('Синхронизация')"
      :aria-valuetext="confirmedText"
      :max="progress?.total ?? 1"
      :value="progress?.complete"
    />
    <span v-if="confirmedText" class="exchange__count">{{ confirmedText }}</span>
    <span v-if="detail" class="exchange__detail" :class="{ 'exchange__detail--offline': history?.state === 'offline' }">
      {{ detail }}
    </span>
  </div>
</template>

<style scoped>
.exchange {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: baseline;
  gap: .35rem .5rem;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.exchange strong, .exchange__percent { color: var(--nf-color-text); }
.exchange__percent { white-space: nowrap; }
.exchange progress, .exchange__count, .exchange__detail { grid-column: 1 / -1; }
.exchange progress { width: 100%; min-width: 0; height: .75rem; accent-color: var(--nf-color-primary, #4563eb); }
.exchange__count, .exchange__detail { line-height: 1.4; font-size: .875rem; }
.exchange__detail { color: var(--nf-color-text-muted); }
.exchange__detail--offline { color: var(--nf-color-warning, #9a6500); }
</style>
