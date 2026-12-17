<script setup lang="ts">
import { gameSprite } from './gameArt'
import './game-showcase.css'

defineProps<{ icon: string; compact?: boolean; locked?: boolean }>()
</script>

<template>
  <span class="game-art" aria-hidden="true"
    :class="{ 'game-art--compact': compact, 'game-art--locked': locked }"
    :data-art="locked ? 'unknown' : icon"
    :style="{ '--art-tint': gameSprite(locked ? 'unknown' : icon)['--art-tint'] }">
    <span class="game-art__image" :style="gameSprite(locked ? 'unknown' : icon)" />
  </span>
</template>

<style scoped>
.game-art {
  position: relative;
  isolation: isolate;
  display: grid;
  place-items: center;
  overflow: hidden;
  flex: none;
  width: 100%;
  padding: .8rem 0;
  border-radius: calc(var(--nf-radius-md) - .35rem);
  background: radial-gradient(ellipse at 50% 70%, var(--nf-color-surface) 0%, transparent 77%),
    linear-gradient(150deg, color-mix(in srgb, var(--art-tint) 25%, var(--nf-color-surface)),
    color-mix(in srgb, var(--art-tint) 9%, var(--nf-color-surface)));
}
.game-art:not(.game-art--compact)::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  background: linear-gradient(145deg, var(--nf-color-progress), var(--art-tint));
  opacity: .14;
  clip-path: polygon(0 76%,12% 66%,37% 91%,63% 98%,92% 63%,100% 74%,100% 100%,0 100%);
}
.game-art__image {
  display: block;
  width: min(94%, var(--game-art-size, 5.5rem));
  aspect-ratio: 1;
  background-repeat: no-repeat;
  filter: drop-shadow(0 .2rem .2rem rgb(0 30 85 / 10%));
}
.game-art--compact {
  width: var(--game-art-size, 1.5rem);
  height: var(--game-art-size, 1.5rem);
  padding: 0;
  border-radius: 0;
  background: none;
}
.game-art--compact .game-art__image { width: 100%; filter: none; }
.game-art--locked .game-art__image { filter: grayscale(1); opacity: .52; }
</style>
