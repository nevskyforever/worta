<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { QUOTA_EXCEEDED_EVENT, validUsage, type StorageUsage } from '@/api/cloudStorage'
import { formatStorage, storageCopy, storageLevel, storagePercent } from '@/content/cloudStorage'
import { useLocaleStore } from '@/stores/locale'

const props = defineProps<{
  read: (signal: AbortSignal) => Promise<StorageUsage>
  refreshing: boolean
}>()
const locale = useLocaleStore()
const copy = computed(() => storageCopy(locale.language))
const usage = ref<StorageUsage>()
const percent = computed(() => usage.value ? storagePercent(usage.value) : 0)
const level = computed(() => storageLevel(percent.value))
const loading = ref(false)
const failed = ref(false)
let request: AbortController | undefined

function size(bytes: number, exact = false) {
  return formatStorage(bytes, locale.language, exact)
}

async function refresh() {
  request?.abort()
  const controller = new AbortController()
  request = controller
  loading.value = true
  failed.value = false
  try {
    const next = await props.read(controller.signal)
    if (controller.signal.aborted) return
    if (!validUsage(next)) throw new Error('invalid_storage_usage')
    usage.value = next
  } catch {
    if (controller.signal.aborted) return
    usage.value = undefined
    failed.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}

watch(() => props.refreshing, busy => { if (!busy) void refresh() })
onMounted(() => {
  void refresh()
  window.addEventListener(QUOTA_EXCEEDED_EVENT, refresh)
  window.addEventListener('online', refresh)
})
onBeforeUnmount(() => {
  request?.abort()
  window.removeEventListener(QUOTA_EXCEEDED_EVENT, refresh)
  window.removeEventListener('online', refresh)
})
</script>

<template>
  <section class="storage-meter" :aria-label="copy.title" :aria-busy="loading" :data-level="level">
    <div class="storage-line">
      <strong>{{ copy.title }}</strong>
      <button type="button" class="nf-button nf-button--secondary" :disabled="loading"
        :aria-label="copy.refresh" @click="refresh">{{ locale.translate('Обновить') }}</button>
    </div>
    <template v-if="usage">
      <div class="storage-line">
        <span :title="size(usage.used_bytes, true)">{{ copy.used }} · {{ size(usage.used_bytes) }}</span>
        <span :title="size(usage.quota_bytes, true)">{{ copy.total }} · {{ size(usage.quota_bytes) }}</span>
      </div>
      <div class="storage-track" role="meter" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="percent"
        :aria-label="copy.title" :aria-valuetext="copy.used + ' ' + size(usage.used_bytes) + ', ' + copy.free + ' ' + size(usage.free_bytes)">
        <span :style="{ width: percent + '%' }" />
      </div>
      <div class="storage-line">
        <strong :title="size(usage.free_bytes, true)">{{ copy.free }} · {{ size(usage.free_bytes) }}</strong>
        <span v-if="usage.quota_bytes">{{ percent }}%</span>
      </div>
      <p v-if="level !== 'normal'" class="storage-warning" role="status">{{ copy[level] }}</p>
      <p>{{ copy.history }}</p>
    </template>
    <p v-else role="status">{{ failed ? copy.failed : copy.loading }}</p>
  </section>
</template>

<style scoped>
.storage-meter {
  --storage-ink: var(--nf-color-primary);
  display: grid;
  gap: var(--nf-space-2);
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: .92rem;
  font-variant-numeric: tabular-nums;
}
.storage-meter[data-level="warning"] { --storage-ink: var(--nf-color-warning, #9a6500); }
.storage-meter[data-level="critical"], .storage-meter[data-level="full"] { --storage-ink: var(--nf-color-danger, #b42318); }
.storage-line { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: .35rem; }
.storage-track { height: .45rem; border-radius: 1rem; background: color-mix(in srgb, currentColor 12%, transparent); }
.storage-track span { display: block; height: 100%; background: var(--storage-ink); border-radius: inherit; }
.storage-meter p { margin: 0; color: var(--nf-color-text-muted); line-height: 1.4; }
.storage-meter .storage-warning { color: var(--storage-ink); font-weight: 600; }
</style>
