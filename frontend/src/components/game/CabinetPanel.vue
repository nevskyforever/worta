<script setup lang="ts">
import { computed, inject, ref } from 'vue'

import { useLocaleStore } from '@/stores/locale'
import type { CabinetRelic, ManuscriptsState } from '@/types/game'
import GameArt from './GameArt.vue'
import GameDetailDialog from './GameDetailDialog.vue'
import CabinetRoom from './room/CabinetRoom.vue'
import BookCover from './room/BookCover.vue'
import { cabinetBooks, manuscriptNamesKey, relicSlots, type CabinetBook } from './room/library'

const props = defineProps<{
  manuscripts: ManuscriptsState
}>()

const locale = useLocaleStore()
const t = locale.translate
type CabinetView = 'room' | 'relics' | 'sets' | 'journeys'
const view = ref<CabinetView>('room')
const openedKey = ref<string | null>(null)
const icons = Object.fromEntries(relicSlots.map((key, index) => [key, 'relic-' + index]))
const names = inject(manuscriptNamesKey, null)
const showLibrary = ref(false)
const openBookKey = ref<string | null>(null)
const relics = computed(() => new Map(props.manuscripts.cabinet.relics.map(relic => [relic.key, relic])))
const sets = computed(() => props.manuscripts.cabinet.sets.map(collection => ({
  ...collection,
  collected: collection.relics.filter(key => relics.value.get(key)?.unlocked).length,
})))
const completed = computed(() => sets.value.filter(collection => collection.unlocked))
const openedRelic = computed(() => view.value !== 'sets' ? relics.value.get(openedKey.value ?? '') : undefined)
const openedSet = computed(() => view.value === 'sets' ? sets.value.find(item => item.key === openedKey.value) : undefined)
const journeys = computed(() => cabinetBooks(props.manuscripts, names?.value, number =>
  names ? t('Книга') + ' ' + locale.formatNumber(number) : t('Удалённая рукопись')))
const openedBook = computed(() => journeys.value.find(item => item.owner_key === openBookKey.value))

function openBook(book: CabinetBook) {
  openBookKey.value = book.owner_key
}

function closeBooks() {
  openBookKey.value = null
  showLibrary.value = false
}

function relicName(relic?: CabinetRelic) {
  return relic?.unlocked ? t(relic.name ?? relic.key) : t('Неизвестная реликвия')
}

function switchView(next: CabinetView) {
  openedKey.value = null
  closeBooks()
  view.value = next
}
</script>

<template>
  <section class="game-panel" :aria-labelledby="'cabinet-title'">
    <header class="panel-heading">
      <div>
        <p>{{ t('Достижения рукописей') }}</p>
        <h2 id="cabinet-title">{{ t('Кабинет реликвий') }}</h2>
      </div>
      <div class="view-switch" role="tablist" :aria-label="t('Раздел кабинета')">
        <button
          v-for="item in (['room', 'relics', 'sets', 'journeys'] as const)"
          :key="item"
          type="button"
          role="tab"
          :data-view="item"
          :aria-selected="view === item"
          :class="{ active: view === item }"
          @click="switchView(item)"
        >
          {{ t({ room: 'Комната', relics: 'Реликвии', sets: 'Наборы', journeys: 'Рукописи' }[item]) }}
          <small v-if="item === 'relics'">{{ manuscripts.cabinet.relics.filter(r => r.unlocked).length }}/{{ relics.size }}</small>
        </button>
      </div>
    </header>

    <CabinetRoom
      v-if="view === 'room'"
      :relics="relics"
      :journeys="journeys"
      @relic="openedKey = $event"
      @book="openBook"
      @library="showLibrary = true"
    />

    <template v-else-if="view === 'relics'">
      <p class="summary">
        {{ t('Открыто') }} · {{ manuscripts.cabinet.relics.filter(item => item.unlocked).length }} / {{ manuscripts.cabinet.relics.length }}
      </p>
      <div class="game-showcase relic-shelf">
        <button
          v-for="relic in manuscripts.cabinet.relics"
          :key="relic.key"
          type="button"
          class="game-tile relic-card"
          :class="{ 'relic-card--locked': !relic.unlocked }"
          aria-haspopup="dialog"
          @click="openedKey = relic.key"
        >
          <GameArt :icon="icons[relic.key] ?? 'unknown'" :locked="!relic.unlocked" />
          <span class="game-tile-badge">{{ relic.unlocked ? t('Открыто') : t('Закрыто') }}</span>
          <span class="game-tile-copy">
            <span class="game-tile-name">{{ relicName(relic) }}</span>
            <span class="game-tile-meta">
              {{ relic.unlocked ? t(relic.effect_description ?? relic.description ?? '') : t(relic.condition) }}
            </span>
            <span v-if="!relic.unlocked" class="relic-row">
              {{ t('Рукописи') }} <strong>{{ locale.formatNumber(relic.progress) }} / {{ locale.formatNumber(relic.required) }}</strong>
            </span>
            <progress
              :value="relic.progress"
              :max="relic.required || 1"
              :aria-label="t('Прогресс открытия реликвии')"
            />
          </span>
        </button>
      </div>
      <button
        v-for="collection in completed"
        :key="collection.key"
        class="completed-set"
        type="button"
        @click="switchView('sets')"
      >
        <GameArt :icon="icons[collection.relics.at(-1) ?? ''] ?? 'unknown'" compact />
        <span>
          <strong>{{ t(collection.name) }}</strong>
          <span class="game-tile-meta">{{ t(collection.description) }}</span>
        </span>
        <span aria-hidden="true">›</span>
      </button>
    </template>

    <template v-else-if="view === 'sets'">
      <p class="summary">{{ t('Собрано') }} · {{ completed.length }} / {{ sets.length }}</p>
      <div class="game-showcase set-shelf">
        <button
          v-for="collection in sets"
          :key="collection.key"
          type="button"
          class="game-tile relic-card"
          :class="{ 'relic-card--locked': !collection.unlocked }"
          aria-haspopup="dialog"
          @click="openedKey = collection.key"
        >
          <span class="set-art">
            <GameArt
              v-for="key in collection.relics"
              :key="key"
              :icon="icons[key] ?? 'unknown'"
              :locked="!relics.get(key)?.unlocked"
              compact
            />
          </span>
          <span class="game-tile-copy">
            <span class="game-tile-name">{{ t(collection.name) }}</span>
            <span class="game-tile-meta">{{ t(collection.description) }}</span>
            <span class="relic-row">
              {{ collection.unlocked ? t('Собрано') : t('Не собрано') }}
              <strong>{{ collection.collected }} / {{ collection.relics.length }}</strong>
            </span>
            <progress :value="collection.collected" :max="collection.relics.length || 1" :aria-label="t('Реликвий в наборе')" />
          </span>
        </button>
      </div>
    </template>

    <div v-else class="journey-list">
      <p v-if="journeys.length === 0" class="empty-copy">
        {{ t('Рубежи рукописей появятся после работы над проектами.') }}
      </p>
      <article v-for="journey in journeys" v-else :key="journey.owner_key">
        <div class="relic-row">
          <h3>
            <button type="button" class="book-link" aria-haspopup="dialog" @click="openBook(journey)">
              {{ journey.title }}
            </button>
          </h3>
          <strong v-if="journey.next">{{ t('Следующий рубеж') }} · {{ journey.next }}%</strong>
          <strong v-else-if="journey.reached === 100">{{ t('Все рубежи пройдены') }}</strong>
        </div>
        <progress :value="journey.reached" max="100" :aria-label="t('Полученные рубежи')" />
        <p>{{ t('Полученные рубежи') }}</p>
        <ul>
          <li v-for="milestone in journey.received_milestones" :key="milestone">
            {{ milestone }}%
          </li>
        </ul>
      </article>
    </div>

    <GameDetailDialog v-if="openedBook" :title="openedBook.title" @close="closeBooks">
      <div class="relic-details">
        <BookCover :title="openedBook.title" :index="openedBook.cover" />
        <div class="relic-row">
          {{ t('Полученные рубежи') }}
          <strong>{{ openedBook.reached }}%</strong>
        </div>
        <progress :value="openedBook.reached" max="100" :aria-label="t('Полученные рубежи')" />
        <p v-if="openedBook.received_milestones.length">
          {{ openedBook.received_milestones.map(mark => mark + '%').join(' · ') }}
        </p>
        <strong v-if="openedBook.reached === 100">{{ t('Книга в шкафу') }}</strong>
        <template v-else>
          <strong v-if="openedBook.next">{{ t('Следующий рубеж') }} · {{ openedBook.next }}%</strong>
          <p>{{ t('При достижении 100% рукопись появится в шкафу.') }}</p>
        </template>
        <button v-if="showLibrary" type="button" class="nf-button nf-button--secondary" @click="openBookKey = null">
          {{ t('Назад') }}
        </button>
      </div>
    </GameDetailDialog>
    <GameDetailDialog v-else-if="showLibrary" :title="t('Все рукописи')" @close="closeBooks">
      <div class="relic-details">
        <p v-if="!journeys.length">{{ t('Рубежи рукописей появятся после работы над проектами.') }}</p>
        <button v-for="book in journeys" :key="book.owner_key" type="button" class="book-row" @click="openBook(book)">
          <BookCover :index="book.cover" :title="book.title" compact />
          <span>
            <strong>{{ book.title }}</strong>
            <span class="game-tile-meta">{{ book.reached === 100 ? t('Книга в шкафу') : t('Полученные рубежи') }} · {{ book.reached }}%</span>
          </span>
          <span aria-hidden="true">›</span>
        </button>
        <p>{{ t('При достижении 100% рукопись появится в шкафу.') }}</p>
      </div>
    </GameDetailDialog>

    <GameDetailDialog
      v-if="openedRelic"
      :title="relicName(openedRelic)"
      :icon="icons[openedRelic.key] ?? 'unknown'"
      :locked="!openedRelic.unlocked"
      @close="openedKey = null"
    >
      <div class="relic-details">
        <p v-if="openedRelic.unlocked && openedRelic.description">{{ t(openedRelic.description) }}</p>
        <p>{{ t(openedRelic.condition) }}</p>
        <strong v-if="openedRelic.unlocked && openedRelic.effect_description">{{ t(openedRelic.effect_description) }}</strong>
        <div class="relic-row">
          {{ t('Рукописи') }}
          <strong>{{ locale.formatNumber(openedRelic.progress) }} / {{ locale.formatNumber(openedRelic.required) }}</strong>
        </div>
        <progress :value="openedRelic.progress" :max="openedRelic.required || 1" :aria-label="t('Прогресс открытия реликвии')" />
        <div class="relic-row">
          <button class="nf-button nf-button--secondary" type="button" @click="switchView('sets')">{{ t('Наборы') }}</button>
          <button class="nf-button" type="button" @click="switchView('journeys')">{{ t('Рукописи') }}</button>
        </div>
      </div>
    </GameDetailDialog>

    <GameDetailDialog v-if="openedSet" :title="t(openedSet.name)" @close="openedKey = null">
      <div class="relic-details">
        <p>{{ t(openedSet.description) }}</p>
        <strong v-if="openedSet.unlocked">{{ t('Бонус набора') }}: +{{ locale.formatNumber(openedSet.bonus * 100) }}%</strong>
        <div class="relic-row">
          {{ t('Реликвий в наборе') }} <strong>{{ openedSet.collected }} / {{ openedSet.relics.length }}</strong>
        </div>
        <div v-for="key in openedSet.relics" :key="key" class="set-member">
          <GameArt :icon="icons[key] ?? 'unknown'" :locked="!relics.get(key)?.unlocked" compact />
          <span>{{ relicName(relics.get(key)) }}</span>
          <strong v-if="relics.get(key)?.unlocked">{{ t('Открыто') }}</strong>
          <strong v-else-if="relics.has(key)">{{ relics.get(key)?.progress }} / {{ relics.get(key)?.required }}</strong>
          <strong v-else>{{ t('Закрыто') }}</strong>
        </div>
        <button class="nf-button" type="button" @click="switchView('relics')">{{ t('Реликвии') }}</button>
      </div>
    </GameDetailDialog>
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

.panel-heading {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nf-space-4);
  align-items: center;
  justify-content: space-between;
}

.panel-heading p,
.panel-heading h2,
.relic-details p,
.journey-list h3,
.journey-list p,
.empty-copy {
  margin: 0;
}

.panel-heading p {
  color: var(--nf-color-accent);
  font-size: 0.75rem;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.panel-heading h2,
.journey-list h3 {
  font-family: var(--nf-font-serif);
}

.view-switch {
  display: inline-flex;
  flex-wrap: wrap;
  max-width: 100%;
  padding: var(--nf-space-1);
  overflow-x: auto;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface-muted);
}

.view-switch button {
  flex: auto;
  min-height: 2.4rem;
  padding: 0.45rem 0.75rem;
  border: 0;
  border-radius: var(--nf-radius-pill);
  background: transparent;
  color: var(--nf-color-text-muted);
  cursor: pointer;
}

.view-switch small {
  margin-left: .3rem;
  font-variant-numeric: tabular-nums;
}

.book-link {
  padding: 0;
  border: none;
  color: var(--nf-color-primary);
  cursor: pointer;
  font: inherit;
  background: none;
  text-align: left;
  overflow-wrap: anywhere;
}

.book-row {
  display: grid;
  align-items: center;
  gap: var(--nf-space-3);
  grid-template-columns: auto minmax(0, 1fr) auto;
  padding: var(--nf-space-3);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface-muted);
  color: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.book-row:hover { border-color: var(--nf-color-primary); }
.book-row strong { display: block; }

.view-switch button.active {
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-primary);
  font-weight: 750;
}

.summary {
  margin: var(--nf-space-4) 0 var(--nf-space-3);
  color: var(--nf-color-text-muted);
  font-weight: 650;
}

.relic-shelf {
  --min-width: 10rem;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, max(var(--min-width), 25% - var(--nf-space-3))), 1fr));
}

.set-shelf {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
}

.relic-card .game-tile-copy {
  display: flex;
  flex-direction: column;
  flex: 1;
  gap: var(--nf-space-2);
}

.relic-card .game-tile-meta {
  margin-bottom: auto;
}

.relic-card .relic-row,
.journey-list p,
.empty-copy {
  color: var(--nf-color-text-muted);
  font-size: 0.875rem;
  line-height: 1.5;
}

.set-art {
  --game-art-size: clamp(2rem, 5vw, 3.5rem);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--nf-space-2);
  min-height: 7rem;
  width: 100%;
  padding: var(--nf-space-2);
  background: linear-gradient(145deg, var(--nf-color-primary-soft), var(--nf-color-surface-muted));
  border-radius: var(--nf-radius-sm);
}

.completed-set,
.set-member {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--nf-space-3);
  overflow-wrap: anywhere;
}

.completed-set {
  --game-art-size: 2.75rem;
  width: 100%;
  padding: var(--nf-space-3);
  margin-top: var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
  background: var(--nf-color-surface-raised);
  text-align: left;
  color: var(--nf-color-text);
  cursor: pointer;
}

.completed-set:hover,
.completed-set:focus-visible {
  border-color: var(--nf-color-primary);
}

.completed-set strong {
  display: block;
  margin-bottom: var(--nf-space-1);
}

.completed-set > span:last-child {
  color: var(--nf-color-primary);
  font-size: 1.5rem;
}

.relic-details {
  display: grid;
  gap: var(--nf-space-3);
  line-height: 1.5;
}

.relic-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--nf-space-2);
  overflow-wrap: anywhere;
}

.relic-row button {
  flex: auto;
}

progress {
  width: 100%;
  height: 0.45rem;
  accent-color: var(--nf-color-progress);
}

.journey-list {
  display: grid;
  gap: var(--nf-space-3);
  margin-top: var(--nf-space-5);
}

.journey-list article {
  padding: var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
}

.journey-list progress {
  margin: var(--nf-space-3) 0;
}

.journey-list ul {
  display: flex;
  flex-wrap: wrap;
  gap: var(--nf-space-2);
  padding: 0;
  margin: var(--nf-space-3) 0 0;
  list-style: none;
}

.journey-list li {
  padding: 0.4rem 0.65rem;
  border-radius: var(--nf-radius-pill);
  background: var(--nf-color-primary-soft);
  color: var(--nf-color-primary);
  font-weight: 750;
}

@media (max-width: 44rem) {
  .game-panel {
    padding: var(--nf-space-4);
  }

  .panel-heading {
    align-items: stretch;
    flex-direction: column;
  }
}

@media (max-width: 32rem) {
  .view-switch {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .view-switch button { padding: .4rem; font-size: .86rem; }
  .view-switch small { display: none; }
  .relic-shelf {
    --min-width: 8rem;
  }
}
</style>
