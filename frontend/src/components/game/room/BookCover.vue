<script setup lang="ts">
import { computed, ref, watchEffect } from 'vue'
import { useBookArtwork } from './artwork'
import { bindingColors, drawBookCover } from './cover'
import type { CabinetBook } from './library'

const props = defineProps<{ book: CabinetBook; compact?: boolean }>()
const canvas = ref<HTMLCanvasElement>()
const getArtwork = useBookArtwork(() => [props.book.coverUrl], props.compact ? 176 : 320)
const artwork = computed(() => getArtwork(props.book.coverUrl))
const binding = computed(() => artwork.value?.color ?? bindingColors[props.book.cover])

watchEffect(() => {
  const element = canvas.value
  if (!element || !window.CanvasRenderingContext2D) return
  const context = element.getContext('2d')
  if (context) {
    drawBookCover(context, element.width, element.height, props.book.cover, props.book.title, artwork.value)
  }
}, { flush: 'post' })
</script>

<template>
  <span aria-hidden="true" class="volume" :class="{ compact, original: !!artwork }"
    :style="{ '--binding': binding }">
    <canvas ref="canvas" class="book-cover" :width="compact ? 176 : 320" :height="compact ? 264 : 480" />
  </span>
</template>

<style scoped>
.volume {
  display: block;
  position: relative;
  box-sizing: border-box;
  width: min(10.15rem, 100%);
  justify-self: center;
  margin: .4rem auto 1rem;
  padding: 3px 3px 3px 12px;
  background: var(--binding);
  border-radius: 6px 6px 7px 6px;
  box-shadow: 0 12px 18px -9px rgb(22 27 44 / 40%), 0 4px 7px -1px rgb(41 53 73 / 20%),
    inset 0 1px 0 #ffffff46, inset 0 -2px 1px #0002;
}
.book-cover { width: 100%; height: auto; display: block; border-radius: 4px 4px 3px 1px; }
.volume::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 10%;
  border-radius: 5px 0 0 6px;
  background: linear-gradient(90deg, #0004, #fff4 24%, #fff1 45%, transparent 58%, #0003 70%, #0002 80%, #fff2 88%, transparent);
}
.volume::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: inset 0 0 0 1px #0002, inset 0 2px 0 #fff2;
}
.compact {
  width: var(--thumbnail-width, 2.9rem);
  margin: 0;
  padding: 1px;
  padding-left: calc(var(--thumbnail-width, 2.9rem) * .08);
  border-radius: 3px;
  box-shadow: 0 2px 4px rgb(22 40 56 / 18%);
}
.compact .book-cover { border-radius: 2px; }
</style>
