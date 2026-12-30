<script setup lang="ts">
import PublicLegalLink from './PublicLegalLink.vue'
</script>

<template>
  <footer class="public-legal-footer"><PublicLegalLink /></footer>
</template>

<style scoped>
.public-legal-footer {
  display: flex;
  justify-content: center;
  flex-shrink: 0;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: .75rem 1rem calc(.75rem + env(safe-area-inset-bottom, 0px));
  text-align: center;
  overflow-wrap: anywhere;
}
.public-legal-footer :deep(a) {
  max-width: 100%;
  text-underline-offset: .2em;
  font-size: .85rem;
}
</style>
