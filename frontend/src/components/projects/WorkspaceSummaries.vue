<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import { pencilOutline, statsChartOutline } from 'ionicons/icons'
import GameArt from '../game/GameArt.vue'
import StreakBadge from './StreakBadge.vue'
import GlobalStreakDialog from './GlobalStreakDialog.vue'
import WritingActivityDialog from './WritingActivityDialog.vue'
import type { WritingActivityDay } from '@/core/statistics/writingActivity'
import { streakIcon } from './streakPresentation'
import { useLocaleStore } from '@/stores/locale'
import type { GlobalStreakLoader, GlobalStreakSummary } from '@/types/api'

const props = defineProps<{
  phone?: boolean
  symbols?: number
  activity?: WritingActivityDay[]
  globalStreak?: GlobalStreakSummary | null
  loadStreak?: GlobalStreakLoader
}>()
const streak = computed(() =>
  props.globalStreak?.enabled && props.globalStreak.status !== 'Off' ? props.globalStreak : null,
)
const locale = useLocaleStore()
const t = locale.translate
const showStreak = ref(false)
const showActivity = ref(false)
watch(() => props.symbols, value => { if (value == null) showActivity.value = false })
watch(streak, value => { if (!value) showStreak.value = false })
</script>

<template>
  <div
    v-if="symbols != null || streak"
    class="workspace-summaries" :class="{ phone }"
  >
    <button v-if="symbols != null" type="button" class="workspace-summary workspace-summary--today"
      aria-haspopup="dialog" :aria-expanded="showActivity" @click="showActivity = true">
      <IonIcon v-if="phone" :icon="pencilOutline" aria-hidden="true" />
      <span>
        <span v-if="!phone" class="streak-caption">{{ t('Текущий писательский день') }}</span>
        <span class="streak-title">{{ t('Написано сегодня') }}</span>
      </span>
      <strong aria-live="polite">{{ locale.formatNumber(symbols, 0) }} {{ locale.formatUnit('symbols', symbols) }}
        <IonIcon v-if="!phone" :icon="statsChartOutline" aria-hidden="true" />
      </strong>
    </button>

    <button v-if="streak" type="button" class="workspace-summary workspace-summary--streak"
      aria-haspopup="dialog" @click="showStreak = true">
      <GameArt v-if="phone" class="phone-streak-art" :icon="streakIcon(streak.status)" compact />
      <span>
        <span v-if="!phone" class="streak-caption">{{ t('Ритм всех проектов') }}</span>
        <span class="streak-title">{{ t('Глобальный стрик') }}</span>
      </span>
      <strong v-if="phone">{{ new Intl.NumberFormat(locale.localeTag, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(streak.length) }}</strong>
      <StreakBadge v-else
        :length="streak.length"
        :max-length="streak.max_length"
        :status="streak.status"
        scope="global"
        show-max
      />
    </button>
    <WritingActivityDialog v-if="showActivity" :activity="activity" @close="showActivity = false" />
    <GlobalStreakDialog v-if="streak && showStreak" :streak="streak" :load-streak="loadStreak" @close="showStreak = false" />
  </div>
</template>

<style scoped>
.workspace-summaries {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--nf-space-3);
  margin-top: var(--nf-space-5);
}

.workspace-summary {
  display: flex;
  min-width: 0;
  gap: var(--nf-space-3);
  align-items: center;
  justify-content: space-between;
  padding: var(--nf-space-3) var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-left: 0.25rem solid var(--nf-color-accent);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
  flex-wrap: wrap;
  cursor: pointer;
  color: var(--nf-color-text);
  text-align: start;
  font: inherit;
}
.workspace-summaries:not(.phone) .workspace-summary:only-of-type { grid-column: 1 / -1; }
.workspace-summary--today { border-left-color: var(--nf-color-success); }
.workspace-summary--today:is(:hover, :focus-visible) { border-color: var(--nf-color-success); }
.workspace-summary--today strong ion-icon { vertical-align: -.1em; margin-inline-start: .25rem; font-size: .82em; }
.workspace-summary--streak:is(:hover, :focus-visible) { border-color: var(--nf-color-accent); }
.streak-caption, .streak-title { display: block; }

.workspace-summary strong {
  margin: 0;
}

.streak-caption {
  color: var(--nf-color-text-muted);
  font-size: 0.72rem;
  font-weight: 700;
}

.streak-title {
  margin-top: var(--nf-space-1);
  font-family: var(--nf-font-serif);
  font-size: 1.08rem;
}

.workspace-summary--today strong {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--nf-color-success);
  font-size: clamp(1.05rem, 1.8vw, 1.32rem);
  text-align: right;
}

.workspace-summary--streak :deep(.streak-badge) {
  flex: 0 1 auto;
}

@media (max-width: 48rem) {
  .workspace-summaries {
    grid-template-columns: 1fr;
  }

  .workspace-summary {
    align-items: flex-start;
  }

  .workspace-summary--today strong {
    text-align: left;
  }
}
.workspace-summaries.phone {
  grid-template-columns: none;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 0;
  margin-top: .8rem;
  padding-block: .65rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface);
}
.phone .workspace-summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: .1rem .5rem;
  padding: 0 .65rem;
  border: 0;
  border-radius: 0;
  box-shadow: none;
  overflow-wrap: anywhere;
}
.phone .workspace-summary + .workspace-summary { border-left: 1px solid var(--nf-color-border); }
.phone ion-icon { grid-row: 1 / 3; align-self: center; color: var(--nf-color-primary); font-size: 1.4rem; }
.phone .phone-streak-art { grid-row: 1 / 3; align-self: center; }
.phone .streak-title { margin: 0; font: 500 .75rem var(--nf-font-sans, sans-serif); color: var(--nf-color-text-muted); }
.phone .workspace-summary strong { min-width: 0; color: var(--nf-color-text); font-size: .92rem; text-align: left; }
@media (max-width: 359px) {
  .phone ion-icon, .phone .phone-streak-art { display: none; }
  .phone .workspace-summary { grid-template-columns: minmax(0, 1fr); }
}
</style>
