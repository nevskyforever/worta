<script setup lang="ts">
import { provide } from 'vue'

import type { GameProfile } from '@/types/game'
import CharacterQuickStats from './CharacterQuickStats.vue'
import GameTabs from './GameTabs.vue'
import { openGameTab, type GameTab } from './gameTab'

const tab = defineModel<GameTab>({ required: true })
provide(openGameTab, (next) => { tab.value = next })
defineProps<{
  profile?: Pick<GameProfile, 'level' | 'coins' | 'health' | 'max_health' | 'inspiration' | 'max_inspiration' | 'writing_session_streak'>
  cloud?: boolean
}>()
</script>

<template>
  <template v-if="profile">
    <GameTabs v-model="tab" />
    <CharacterQuickStats v-if="tab !== 'overview'" :profile="profile" :cloud="cloud" />
    <section :id="`game-panel-${tab}`" class="active-game-panel" role="tabpanel"
      :aria-labelledby="`game-tab-${tab}`" tabindex="0">
      <slot />
    </section>
  </template>
  <slot v-else />
</template>

<style scoped src="./game-tabs.css"></style>
