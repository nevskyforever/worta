<script lang="ts">
import type { InjectionKey } from 'vue'

export const openLegalReviewKey: InjectionKey<() => void> = Symbol('openLegalReview')
</script>

<script setup lang="ts">
import { provide, ref, watch } from 'vue'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'
import CloudLegalReviewDialog from './CloudLegalReviewDialog.vue'

// Keep a single review for restored sessions, including when Settings is not mounted.
const cloud = useCloudSessionStore()
const locale = useLocaleStore()
const open = ref(false)
watch(() => cloud.status, status => { open.value = status === 'legal_required' }, { immediate: true })
provide(openLegalReviewKey, () => { open.value = true })
</script>

<template>
  <slot />
  <CloudLegalReviewDialog v-if="open && cloud.status === 'legal_required'" :documents="cloud.legalDocuments"
    :busy="cloud.busy" :stale="cloud.legalStale" :error="cloud.errorMessage && locale.translate(cloud.errorMessage)"
    can-refresh @close="open = false" @refresh="cloud.refreshLegalDocuments" @accept="cloud.acceptLegalDocuments" />
</template>
