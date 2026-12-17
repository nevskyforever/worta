<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useLocaleStore } from '@/stores/locale'
import GameArt from './GameArt.vue'

defineProps<{ title: string; icon?: string; locked?: boolean; busy?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const t = useLocaleStore().translate
const dialog = ref<HTMLDialogElement>()

onMounted(() => {
  const node = dialog.value!
  if (node.showModal) node.showModal()
  else node.setAttribute('open', '')
})
onBeforeUnmount(() => dialog.value?.close?.())
</script>

<template>
  <dialog ref="dialog" class="game-detail" :aria-label="title"
    @cancel.prevent="!busy && emit('close')" @click.self="!busy && emit('close')">
    <div class="game-detail-body">
      <button class="game-detail-close" type="button" :disabled="busy" :aria-label="t('Закрыть')" @click="emit('close')">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
      <GameArt v-if="icon" class="game-detail-art" :icon="icon" :locked="locked" />
      <h2>{{ title }}</h2>
      <slot />
    </div>
  </dialog>
</template>

<style scoped>
.game-detail {
  position: fixed;
  inset: 0;
  box-sizing: border-box;
  margin: auto;
  padding: 0;
  max-width: calc(100% - 1.5rem);
  width: 27rem;
  max-height: calc(100dvh - 2rem);
  overflow: auto;
  overscroll-behavior: contain;
  color: var(--nf-color-text);
  background: var(--nf-color-surface);
  border: none;
  border-radius: var(--nf-radius-lg);
  box-shadow: 0 18px 58px rgb(11 19 41 / 30%);
}
.game-detail::backdrop { background: rgb(14 30 59 / 44%); backdrop-filter: blur(3px); }
.game-detail-body { position: relative; padding: 1.25rem; overflow-wrap: anywhere; }
.game-detail-body h2 { font-size: 1.3rem; line-height: 1.25; margin: .25rem 2.25rem 1rem 0; }
.game-detail-art { --game-art-size: 7.5rem; width: calc(100% + 1.4rem); margin: -.7rem -.7rem 1rem; }
.game-detail-close {
  position: absolute;
  top: .95rem;
  right: .95rem;
  display: grid;
  place-items: center;
  z-index: 1;
  width: 2.25rem;
  height: 2.25rem;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--nf-color-border);
  color: var(--nf-color-text);
  background: var(--nf-color-surface);
  cursor: pointer;
}
.game-detail-close:hover { background: var(--nf-color-primary-soft); }
</style>
