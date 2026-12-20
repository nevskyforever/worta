<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { validByteCount } from '@/api/cloudStorage'
import { storageCopy } from '@/content/cloudStorage'
import { useLocaleStore } from '@/stores/locale'
import { useAdminText } from './copy'

const props = defineProps<{ bytes: number | null; individual?: boolean; busy: boolean }>()
const emit = defineEmits<{ save: [value: number | null] }>()
const { t } = useAdminText()
const locale = useLocaleStore()
const units = computed(() => storageCopy(locale.language).units)
const amount = ref<number | ''>('')
const unit = ref(2)
watch(() => props.bytes, bytes => {
  // A pre-existing quota may be an arbitrary byte count. Preserve it exactly.
  unit.value = bytes ? [3, 2, 1, 0].find(i => bytes % (1024 ** i) === 0)! : 2
  amount.value = bytes === null ? '' : bytes / (1024 ** unit.value)
}, { immediate: true })
const maximum = computed(() => Math.floor(Number.MAX_SAFE_INTEGER / (1024 ** unit.value)))
const value = computed(() => validByteCount(amount.value) && amount.value <= maximum.value
  ? amount.value * (1024 ** unit.value) : undefined)

function save() {
  if (!props.busy && value.value !== undefined && value.value !== props.bytes) emit('save', value.value)
}
</script>
<template>
  <form class="w-flex ua-storage-form" @submit.prevent="save">
    <label class="ua-rowlabel">
      {{ t(individual ? 'userStorage' : 'defaultStorage') }}
      <input v-model.number="amount" type="number" :disabled="busy" min="0" :max="maximum"
        required step="1" :placeholder="individual ? t('global') : undefined" />
    </label>
    <select v-model="unit" :disabled="busy" :aria-label="t('storageUnits')">
      <option v-for="(name, index) in units.slice(0, 4)" :key="index" :value="index">{{ name }}</option>
    </select>
    <button class="ua-btn ua-main" type="submit" :disabled="busy || value === undefined || value === bytes">
      {{ t('save') }}
    </button>
    <button v-if="individual && bytes !== null" class="ua-btn" type="button" :disabled="busy" @click="emit('save', null)">
      {{ t('restoreGlobal') }}
    </button>
  </form>
</template>
