<script setup lang="ts">
import { computed, ref } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import type { GameSkills } from '@/types/game'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'

const props = defineProps<{
  skills: GameSkills
  busy: boolean
}>()

const emit = defineEmits<{
  increase: [skillId: string]
}>()

const locale = useLocaleStore()
const t = locale.translate
const openedKey = ref<string | null>(null)
const opened = computed(() => props.skills.items.find(skill => skill.key === openedKey.value))
const canInvest = computed(() => !props.busy && props.skills.available_points > 0)
const icons: Record<string, string> = {
  productivity: 'skill-0', profitability: 'skill-1', endurance: 'skill-2',
}
const targets: Record<string, string> = {
  exp: 'Опыт', coins: 'Монеты', health_recovery: 'Восстановление здоровья',
}

function invest(key: string) {
  if (!canInvest.value) return
  openedKey.value = null
  emit('increase', key)
}
</script>

<template>
  <p class="notice">
    {{ t('Доступно очков навыков') }}: <strong>{{ locale.formatNumber(skills.available_points) }}</strong>
  </p>
  <div class="game-showcase">
    <div v-for="skill in skills.items" :key="skill.key" class="game-tile">
      <button
        class="growth-preview"
        type="button"
        aria-haspopup="dialog"
        :aria-label="t(skill.name)"
        @click="openedKey = skill.key"
      >
        <GameArt :icon="icons[skill.key] ?? 'unknown'" />
      </button>
      <article class="feature-card game-tile-copy growth-card">
        <span class="game-tile-badge">
          {{ t('Вложено') }} · <span class="skill-level">{{ locale.formatNumber(skill.points) }}</span>
        </span>
        <h3 class="game-tile-name">{{ t(skill.name) }}</h3>
        <div class="growth-row">
          <span class="game-tile-meta">
            {{ t(targets[skill.target] ?? 'Текущий бонус') }} +{{ locale.formatNumber(skill.bonus * 100) }}%
          </span>
          <button
            class="nf-button nf-button--secondary skill-plus"
            type="button"
            :aria-label="t('Вложить 1 очко') + ' · ' + t(skill.name)"
            :title="t('Вложить 1 очко')"
            :disabled="!canInvest"
            @click="invest(skill.key)"
          >+</button>
        </div>
      </article>
    </div>
  </div>
  <details class="coefficients">
    <summary>{{ t('Подробные коэффициенты') }}</summary>
    <dl>
      <div v-for="coefficient in skills.coefficients" :key="coefficient.key">
        <dt>{{ t(targets[coefficient.name] ?? coefficient.name) }}</dt>
        <dd>
          {{ locale.formatNumber(coefficient.value) }}
          <template v-if="coefficient.description"> · {{ t(coefficient.description) }}</template>
        </dd>
      </div>
    </dl>
  </details>

  <GameDetailDialog
    v-if="opened"
    :title="t(opened.name)"
    :icon="icons[opened.key] ?? 'unknown'"
    @close="openedKey = null"
  >
    <div class="growth-details">
      <p>{{ t(targets[opened.target] ?? 'Текущий бонус') }} · {{ t('Вложено') }} {{ locale.formatNumber(opened.points) }}</p>
      <div class="growth-row">
        {{ t('Текущий бонус') }} <strong>+{{ locale.formatNumber(opened.bonus * 100) }}%</strong>
      </div>
      <div v-if="skills.available_points > 0 && icons[opened.key]" class="growth-row">
        {{ t('После улучшения') }} <strong>+{{ locale.formatNumber(opened.bonus * 100 + 25) }}%</strong>
      </div>
      <div class="growth-row">
        {{ t('Доступно очков навыков') }} <strong>{{ locale.formatNumber(skills.available_points) }}</strong>
      </div>
      <div class="growth-row">
        {{ t('Очков за уровень') }} <strong>{{ locale.formatNumber(skills.points_per_level) }}</strong>
      </div>
      <button class="nf-button skill-invest" type="button" :disabled="!canInvest" @click="invest(opened.key)">
        {{ t('Вложить 1 очко') }}
      </button>
    </div>
  </GameDetailDialog>
</template>

<style scoped>
.notice {
  margin: 0 0 var(--nf-space-4);
  color: var(--nf-color-text-muted);
  line-height: 1.5;
}

.game-tile-meta {
  flex: 1 1 6rem;
}

.skill-plus {
  flex: 0 0 2.75rem;
  justify-content: center;
  padding: 0;
  border-color: transparent;
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
  font-size: 1.25rem;
}

.coefficients {
  margin-top: var(--nf-space-5);
  padding: var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
}

.coefficients summary {
  cursor: pointer;
  font-weight: 750;
}

.coefficients dl {
  display: grid;
  gap: var(--nf-space-2);
  margin: var(--nf-space-4) 0 0;
}

.coefficients dl div {
  display: flex;
  gap: var(--nf-space-2);
  justify-content: space-between;
}

dt {
  color: var(--nf-color-text-muted);
}

dd {
  margin: 0;
  font-weight: 750;
}

@media (max-width: 44rem) {
  .coefficients dl div {
    flex-wrap: wrap;
  }
}
</style>
