<script setup lang="ts">
import { ref, watchEffect } from 'vue'
import { drawBookCover } from './cover'

const props = defineProps<{ title: string; index: number; compact?: boolean }>()
const canvas = ref<HTMLCanvasElement>()

watchEffect(() => {
  const element = canvas.value
  if (!element || !window.CanvasRenderingContext2D) return
  const context = element.getContext('2d')
  if (context) drawBookCover(context, element.width, element.height, props.index, props.title)
}, { flush: 'post' })
</script>

<template>
  <canvas ref="canvas" class="book-cover" aria-hidden="true" :class="{ compact }"
    :width="compact ? 65 : 325" :height="compact ? 89 : 445" />
</template>

<style scoped>
.book-cover {
  display: block;
  width: 6rem;
  height: auto;
  margin: .25rem auto;
  border-radius: 2px 6px 6px 2px;
  background: var(--nf-color-primary);
  box-shadow: 0 4px 8px rgb(20 38 59 / 18%);
}
.compact { width: 2rem; margin: 0; border-radius: 2px; }
</style>
