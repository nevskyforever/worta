<script setup lang="ts">
import type { AdminLevel } from '@/api/admin'
import { useAdminText } from './copy'

const value = defineModel<AdminLevel | null>({ required: true })
defineProps<{ disabled?: boolean }>()
const { t } = useAdminText()
</script>
<template>
  <div class="ua-role-field">
    <label class="ua-field">
      {{ t('permissions') }}
      <select v-model="value" :disabled="disabled">
        <option :value="null">{{ t('user') }}</option>
        <option v-for="level in [1, 2, 3]" :key="level" :value="level">
          {{ t('admin') }} · {{ t('level') }} {{ level }}
        </option>
      </select>
    </label>
    <p v-if="value" class="ua-caption">
      {{ t(value === 1 ? 'rights1' : value === 2 ? 'rights2' : 'rights3') }}
      {{ t('requireOtp') }}
    </p>
  </div>
</template>
