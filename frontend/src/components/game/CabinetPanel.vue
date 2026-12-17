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
const openedKey = ref<string | null>(null)
const setKey = ref<string | null>(null)
const icons = Object.fromEntries(relicSlots.map((key, index) => [key, 'relic-' + index]))
const names = inject(manuscriptNamesKey, null)
const showLibrary = ref(false)
const openBookKey = ref<string | null>(null)
const relics = computed(() => new Map(props.manuscripts.cabinet.relics.map(relic => [relic.key, relic])))
const sets = computed(() => props.manuscripts.cabinet.sets.map(collection => ({
  ...collection,
  collected: collection.relics.filter(key => relics.value.get(key)?.unlocked).length,
})))
const openedRelic = computed(() => relics.value.get(openedKey.value ?? ''))
const relatedSets = computed(() => sets.value.filter(item => item.relics.includes(openedKey.value ?? '')))
const openedSet = computed(() => relatedSets.value.find(item => item.key === setKey.value))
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

function closeRelic() {
  setKey.value = null
  openedKey.value = null
}

function openLibrary() {
  closeRelic()
  showLibrary.value = true
}
</script>

<template>
  <section class="game-panel" aria-labelledby="cabinet-title">
    <CabinetRoom
      :relics="relics"
      :journeys="journeys"
      @relic="openedKey = $event"
      @book="openBook"
      @library="openLibrary"
    />

    <GameDetailDialog v-if="openedBook" :title="openedBook.title" @close="closeBooks">
      <div class="relic-details">
        <BookCover :book="openedBook" />
        <div class="relic-row">
          {{ t('Полученные рубежи') }}
          <strong>{{ openedBook.reached }}%</strong>
        </div>
        <progress :value="openedBook.reached" max="100" :aria-label="t('Полученные рубежи')" />
        <p v-if="openedBook.received_milestones.length" class="book-milestones">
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
          <BookCover :book="book" compact />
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
      v-if="openedRelic && !openedSet"
      :title="relicName(openedRelic)"
      :icon="icons[openedRelic.key] ?? 'unknown'"
      :locked="!openedRelic.unlocked"
      @close="closeRelic"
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
        <button v-for="collection in relatedSets" :key="collection.key"
          type="button" class="collection" :data-set="collection.key"
          aria-haspopup="dialog" @click="setKey = collection.key">
          <span>
            <strong>{{ t(collection.name) }}</strong>
            <span class="game-tile-meta">
              {{ collection.unlocked ? t('Собрано') : t('Не собрано') }} ·
              {{ locale.formatNumber(collection.collected) }} / {{ locale.formatNumber(collection.relics.length) }}
            </span>
          </span>
          <span aria-hidden="true">›</span>
        </button>
        <button class="nf-button nf-button--secondary" type="button" data-action="all" @click="openLibrary">
          {{ t('Все рукописи') }}
        </button>
      </div>
    </GameDetailDialog>

    <GameDetailDialog v-if="openedSet" :title="t(openedSet.name)" @close="closeRelic">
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
        <button class="nf-button nf-button--secondary" type="button" data-action="back" @click="setKey = null">
          {{ t('Назад') }}
        </button>
      </div>
    </GameDetailDialog>
  </section>
</template>

<style scoped>
.game-panel {
  min-width: 0;
  overflow-wrap: anywhere;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  background: var(--nf-color-surface);
  box-shadow: var(--nf-shadow-card);
  padding: clamp(.5rem, 1.5vw, 1.25rem);
}
.relic-details p { margin: 0; }

.collection,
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

.collection:hover, .book-row:hover { border-color: var(--nf-color-primary); }
.collection { grid-template-columns: minmax(0, 1fr) auto; }
.collection .game-tile-meta,
.book-row .game-tile-meta { display: block; margin-top: .24rem; }
.collection > span:last-child,
.book-row > span:last-child {
  font-size: 1.4rem;
  line-height: 1;
  color: var(--nf-color-text-muted);
  margin-right: .25rem;
}
.relic-details:has(.book-row) { gap: .55rem; }
.relic-details:has(.book-row) > p { margin-top: .25rem; font-size: .87rem; }

.set-member {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--nf-space-3);
  overflow-wrap: anywhere;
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

@media (max-width: 44rem) {
  .game-panel { margin-inline: -.5rem; }
  .relic-details { gap: .65rem; }
  .book-row, .collection { padding: .6rem; gap: .65rem; }
  .set-member { font-size: .88rem; gap: .5rem; }
  .relic-details .nf-button { min-height: 44px; }
  .relic-details > .volume { width: min(9.5rem, 36dvh); }
}
</style>
