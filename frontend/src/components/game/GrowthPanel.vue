<script setup lang="ts">
import { ref } from 'vue'

import GameArt from '@/components/game/GameArt.vue'
import InspirationPanel from '@/components/game/InspirationPanel.vue'
import QuestsPanel from '@/components/game/QuestsPanel.vue'
import SkillsPanel from '@/components/game/SkillsPanel.vue'
import SpecializationPanel from '@/components/game/SpecializationPanel.vue'
import { useLocaleStore } from '@/stores/locale'
import type {
  GameQuests,
  GameSkills,
  InspirationState,
  SpecializationsState,
} from '@/types/game'

const props = withDefaults(defineProps<{
  creativeBusy?: boolean
  inspirationBusy?: boolean
  inspiration?: Pick<InspirationState, 'abilities'> & Partial<Pick<InspirationState, 'creative_event'>>
  inspirationPoints: number
  specializationBusy?: boolean
  specializations?: SpecializationsState
  skills: GameSkills
  questsBusy?: boolean
  quests?: GameQuests
  level: number
  busy: boolean
}>(), { creativeBusy:undefined, specializationBusy: undefined, inspirationBusy: undefined, questsBusy: undefined })

const emit = defineEmits<{
  activateInspiration: [abilityId: string]
  resolveCreativeEvent: [choice: 'safe' | 'risk']
  selectSpecialization: [specializationId: string]
  activateSpecialization: []
  increaseSkill: [skillId: string]
  startQuest: [questId: string]
  abandonQuest: [questId: string]
}>()

type GrowthTab = 'inspiration' | 'specialization' | 'skills' | 'quests'

const locale = useLocaleStore()
const t = locale.translate
const tab = ref<GrowthTab>(props.inspiration ? 'inspiration' : 'skills')
const tabs: ReadonlyArray<{ key: GrowthTab; label: string; icon: string }> = [
  { key: 'inspiration', label: 'Вдохновение', icon: 'inspiration' },
  { key: 'specialization', label: 'Специализация', icon: 'quill' },
  { key: 'skills', label: 'Навыки', icon: 'book' },
  { key: 'quests', label: 'Задания', icon: 'scroll' },
]
</script>

<template>
  <section class="game-panel" :aria-labelledby="'growth-title'">
    <header class="panel-heading">
      <p>{{ t('Развитие') }}</p>
      <h2 id="growth-title">{{ t('Способности и задания') }}</h2>
    </header>

    <div class="growth-tabs" role="tablist" :aria-label="t('Раздел развития')">
      <button
        v-for="item in tabs.filter(entry => entry.key === 'specialization' ? specializations : props[entry.key])"
        :key="item.key"
        :id="`growth-tab-${item.key}`"
        type="button"
        role="tab"
        :aria-selected="tab === item.key"
        :aria-controls="`growth-panel-${item.key}`"
        :class="{ active: tab === item.key }"
        @click="tab = item.key"
      >
        <GameArt :icon="item.icon" compact />
        {{ t(item.label) }}
      </button>
    </div>

    <div
      :id="`growth-panel-${tab}`"
      role="tabpanel"
      :aria-labelledby="`growth-tab-${tab}`"
      tabindex="0"
    >
      <InspirationPanel
        v-if="tab === 'inspiration' && inspiration"
        :inspiration="inspiration"
        :points="inspirationPoints"
        :busy="inspirationBusy ?? busy"
        @activate="(id) => emit('activateInspiration', id)"
        :creative-busy="creativeBusy ?? busy"
        @resolve="(choice) => emit('resolveCreativeEvent', choice)"
      />
      <SpecializationPanel
        v-else-if="tab === 'specialization' && specializations"
        :specializations="specializations"
        :level="level"
        :busy="specializationBusy ?? busy"
        @select="(id) => emit('selectSpecialization', id)"
        @activate="emit('activateSpecialization')"
      />
      <SkillsPanel
        v-else-if="tab === 'skills'"
        :skills="skills"
        :busy="busy"
        @increase="(id) => emit('increaseSkill', id)"
      />
      <QuestsPanel
        v-else-if="quests"
        :quests="quests"
        :level="level"
        :busy="questsBusy ?? busy"
        @start="(id) => emit('startQuest', id)"
        @abandon="(id) => emit('abandonQuest', id)"
      />
    </div>
  </section>
</template>

<style scoped>
.game-panel {
  min-width: 0;
  overflow-wrap: anywhere;
  padding: var(--nf-space-5);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
}

.panel-heading p,
.panel-heading h2 {
  margin: 0;
}

.panel-heading p {
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.panel-heading h2 {
  font-family: var(--nf-font-serif);
}

.growth-tabs {
  display: flex;
  gap: var(--nf-space-1);
  margin: var(--nf-space-5) 0;
  overflow-x: auto;
  border-bottom: 1px solid var(--nf-color-border);
}

.growth-tabs button {
  display: inline-flex;
  align-items: center;
  gap: var(--nf-space-2);
  flex: 0 0 auto;
  min-height: 2.8rem;
  padding: 0.65rem 0.85rem;
  border: 0;
  border-bottom: 3px solid transparent;
  background: transparent;
  color: var(--nf-color-text-muted);
  cursor: pointer;
}

.growth-tabs button.active {
  border-bottom-color: var(--nf-color-primary);
  color: var(--nf-color-primary);
  font-weight: 750;
}

:deep(.game-showcase) {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr));
}

/* The illustration opens details across the tile. The action stays a separate control. */
:deep(.growth-preview) {
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

:deep(.growth-preview::after) {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: var(--nf-radius-md);
}

:deep(.growth-preview:focus-visible::after) {
  outline: 3px solid var(--nf-color-focus);
}

:deep(.growth-card) {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: var(--nf-space-2);
}

:deep(.growth-card h3) {
  margin: 0;
}

:deep(.growth-card .game-tile-badge) {
  pointer-events: none;
}

:deep(.growth-card .nf-button) {
  position: relative;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}

:deep(.growth-row) {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--nf-space-2);
}

:deep(.growth-card .growth-row) {
  margin-top: auto;
}

:deep(.growth-details) {
  display: grid;
  gap: var(--nf-space-3);
}

:deep(.growth-details p) {
  margin: 0;
  line-height: 1.5;
}

[role='tabpanel']:focus-visible {
  outline: 3px solid var(--nf-color-focus);
  outline-offset: 3px;
}

@media (max-width: 44rem) {
  .game-panel {
    padding: var(--nf-space-4);
  }
}

@media (max-width: 32rem) {
  :deep(.game-showcase) {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
  }
}
</style>
