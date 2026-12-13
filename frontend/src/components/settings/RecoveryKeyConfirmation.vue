<script setup lang="ts">
import { IonIcon } from '@ionic/vue'
import { warningOutline } from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'

defineProps<{ recoveryKeyText: string; busy: boolean }>()
const emit = defineEmits<{ confirm: [] }>()
const t = useLocaleStore().translate
</script>

<template>
  <div class="cloud-sync-card__recovery" role="region" :aria-label="t('ключ восстановления')">
    <p class="cloud-sync-card__warning">
      <IonIcon :icon="warningOutline" aria-hidden="true" />
      {{ t('Сохраните этот ключ восстановления самостоятельно до продолжения. Он не сохраняется приложением и не передаётся серверу.') }}
    </p>
    <output class="cloud-sync-card__recovery-key">{{ recoveryKeyText }}</output>
    <p>{{ t('Восстановление доступа через ключ восстановления пока не реализовано. Не удаляйте его и не рассчитывайте на автоматическое восстановление.') }}</p>
    <div class="cloud-sync-card__actions">
      <button class="nf-button" type="button" :disabled="busy" @click="emit('confirm')">{{ t('Я сохранил(а) ключ восстановления') }}</button>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.cloud-sync-card__recovery p { margin: 0; }
.cloud-sync-card__warning { display: flex; gap: var(--nf-space-2); align-items: flex-start; }
.cloud-sync-card__warning ion-icon { flex: 0 0 auto; margin-top: .15rem; }
.cloud-sync-card__warning { color: var(--nf-color-warning, #9a6500); line-height: 1.45; }
.cloud-sync-card__actions { display: flex; flex-wrap: wrap; gap: var(--nf-space-2); align-items: center; }
.cloud-sync-card__recovery { display: grid; gap: var(--nf-space-3); }
.cloud-sync-card__recovery-key { overflow-wrap: anywhere; padding: var(--nf-space-3); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-2); background: var(--nf-color-canvas-muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
