<script setup lang="ts">
import { computed } from 'vue'
import { IonIcon } from '@ionic/vue'
import { pencilOutline } from 'ionicons/icons'
import GameArt from '../game/GameArt.vue'
import StreakBadge from './StreakBadge.vue'
import { streakIcon } from './streakIcon'
import { useLocaleStore } from '@/stores/locale'
import type { GlobalStreakSummary } from '@/types/api'

const props = defineProps<{ phone?: boolean; symbols?: number; globalStreak?: GlobalStreakSummary | null }>()
const streak = computed(() =>
  props.globalStreak?.enabled && props.globalStreak.status !== 'Off' ? props.globalStreak : null,
)
const locale = useLocaleStore()
const t = locale.translate
</script>

<template>
  <div
    v-if="symbols != null || streak"
    class="workspace-summaries" :class="{ phone }"
  >
    <section v-if="symbols != null" class="workspace-summary workspace-summary--today" role="status">
      <IonIcon v-if="phone" :icon="pencilOutline" aria-hidden="true" />
      <div>
        <p>{{ t('Текущий писательский день') }}</p>
        <h2>{{ t('Написано сегодня') }}</h2>
      </div>
      <strong>{{ locale.formatNumber(symbols, 0) }} {{ locale.formatUnit('symbols', symbols) }}</strong>
    </section>

    <section v-if="streak" class="workspace-summary workspace-summary--streak">
      <GameArt v-if="phone" class="phone-streak-art" :icon="streakIcon(streak.status)" compact />
      <div>
        <p>{{ t('Ритм всех проектов') }}</p>
        <h2>{{ t('Глобальный стрик') }}</h2>
      </div>
      <strong v-if="phone">{{ new Intl.NumberFormat(locale.localeTag, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(streak.length) }}</strong>
      <StreakBadge v-else
        :length="streak.length"
        :max-length="streak.max_length"
        :status="streak.status"
        scope="global"
        show-max
      />
    </section>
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
}

.workspace-summary--today {
  border-left-color: var(--nf-color-success);
}

.workspace-summaries:not(.phone) .workspace-summary:only-child { grid-column: 1 / -1; }
.workspace-summary--streak { flex-wrap: wrap; }

.workspace-summary p,
.workspace-summary h2,
.workspace-summary strong {
  margin: 0;
}

.workspace-summary p {
  color: var(--nf-color-text-muted);
  font-size: 0.72rem;
  font-weight: 700;
}

.workspace-summary h2 {
  margin-top: var(--nf-space-1);
  font-family: var(--nf-font-serif);
  font-size: 1.08rem;
}

.workspace-summary--today strong {
  min-width: max-content;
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
.phone p { display: none; }
.phone h2 { margin: 0; font: 500 .75rem var(--nf-font-sans, sans-serif); color: var(--nf-color-text-muted); }
.phone .workspace-summary strong { min-width: 0; color: var(--nf-color-text); font-size: .92rem; text-align: left; }
@media (max-width: 359px) {
  .phone ion-icon, .phone .phone-streak-art { display: none; }
  .phone .workspace-summary { grid-template-columns: minmax(0, 1fr); }
}
</style>
