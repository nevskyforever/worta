<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import {
  closeOutline, documentTextOutline, folderOpenOutline, gitBranchOutline, journalOutline,
  layersOutline, searchOutline,
} from 'ionicons/icons'
import { useLocaleStore } from '@/stores/locale'
import { searchSession } from './session'
import type { SearchHit, SearchResults } from './engine'
import type { SearchKind, SearchLoader, SearchTarget } from './types'

const props = defineProps<{
  load: SearchLoader
  openResult: (target: SearchTarget) => Promise<boolean>
  offline?: boolean
  loading?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const t = useLocaleStore().translate
const categories = {
  document: { title: 'Тексты', label: 'Текст', icon: documentTextOutline },
  note: { title: 'Заметки', label: 'Заметка', icon: journalOutline },
  map: { title: 'Карты', label: 'Карта', icon: gitBranchOutline },
  project: { title: 'Проекты', label: 'Проект', icon: folderOpenOutline },
  stage: { title: 'Этапы', label: 'Этап', icon: layersOutline },
}
const pageSize = 40
const dialog = ref<HTMLDialogElement>()
const input = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const query = ref('')
const kind = ref<SearchKind | null>(null)
const active = ref(0)
const results = shallowRef<SearchResults>()
const partial = ref(false)
const failed = ref(false)
const opening = ref(false)
const openFailed = ref(false)
const search = shallowRef<ReturnType<typeof searchSession>>()
const pending = computed(() => !props.offline && !failed.value && (!search.value || (!!query.value.trim() && !results.value)))
let controller: AbortController | undefined
let timer: number | undefined

async function reload(retry = false) {
  controller?.abort()
  const request = new AbortController()
  controller = request
  search.value = undefined
  failed.value = partial.value = openFailed.value = false
  if (props.offline || props.loading) return
  try {
    const snapshot = await props.load(request.signal, retry)
    if (request.signal.aborted) return
    partial.value = !!snapshot.partial
    search.value = searchSession(snapshot.entries, request.signal, value => {
      if (timer === undefined) results.value = value
    })
  } catch {
    if (!request.signal.aborted) failed.value = true
  }
}

function run(limit = pageSize) {
  timer = undefined
  search.value?.({ text: query.value, kind: kind.value, limit })
}

watch([query, kind, search], () => {
  window.clearTimeout(timer)
  results.value = undefined
  active.value = 0
  openFailed.value = false
  if (list.value) list.value.scrollTop = 0
  if (search.value) timer = window.setTimeout(run, 70)
})

function chooseFilter(filter: SearchKind | null) {
  kind.value = filter
  input.value?.focus()
}

async function select(hit?: SearchHit) {
  if (!hit || opening.value || props.offline) return
  opening.value = true
  openFailed.value = false
  try {
    if (await props.openResult(hit.target)) emit('close')
    else openFailed.value = true
  } catch {
    openFailed.value = true
  } finally {
    opening.value = false
  }
}

function onKey(event: KeyboardEvent) {
  if (event.isComposing) return
  const hits = results.value?.hits
  if (!hits?.length) return
  if (event.key === 'Enter') {
    event.preventDefault()
    void select(hits[active.value])
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    active.value = (active.value + (event.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length
    void nextTick(() => list.value?.children[active.value]?.scrollIntoView?.({ block: 'nearest' }))
  }
}

watch([() => props.loading, () => props.offline], () => reload())
onMounted(() => {
  if (dialog.value?.showModal) dialog.value.showModal()
  else dialog.value?.setAttribute('open', '')
  input.value?.focus()
  void reload()
})
onBeforeUnmount(() => {
  window.clearTimeout(timer)
  controller?.abort()
  dialog.value?.close?.()
})
</script>

<template>
  <dialog ref="dialog" class="global-search" :aria-label="t('Глобальный поиск')" @cancel.prevent="emit('close')"
    @click.self="emit('close')" @keydown.stop>
    <div class="panel">
      <div class="field">
        <IonIcon :icon="searchOutline" aria-hidden="true" />
        <input ref="input" v-model="query" type="search" role="combobox" autocomplete="off"
          :aria-label="t('Глобальный поиск')" :placeholder="t('Глобальный поиск')" maxlength="240" spellcheck="false"
          aria-controls="search-results" :aria-expanded="!!results?.hits.length" aria-autocomplete="list"
          :aria-activedescendant="results?.hits.length ? 'search-hit-' + active : undefined" @keydown="onKey" />
        <button type="button" class="close" :aria-label="t('Закрыть')" @click="emit('close')">
          <IonIcon :icon="closeOutline" aria-hidden="true" />
        </button>
      </div>
      <div class="filters">
        <button type="button" :aria-pressed="!kind" @click="chooseFilter(null)">{{ t('Все') }}</button>
        <button v-for="(category, key) in categories" :key="key" type="button"
          :aria-pressed="kind === key" @click="chooseFilter(key)">{{ t(category.title) }}</button>
      </div>
      <p v-if="offline" role="alert">{{ t('Для поиска в веб-версии подключитесь к сети.') }}</p>
      <p v-else-if="failed || partial" role="alert">
        {{ failed ? t('Не удалось загрузить данные для поиска.') : t('Часть материалов недоступна для поиска.') }}
        <button type="button" class="retry" @click="reload(true)">{{ t('Повторить') }}</button>
      </p>
      <p v-if="openFailed" role="alert">{{ t('Не удалось открыть результат. Проверьте, сохранены ли изменения.') }}</p>
      <p v-if="!offline && !failed" role="status">
        <template v-if="pending">{{ t('Загрузка…') }}</template>
        <template v-else-if="!query.trim()">{{ t('Введите название, тег или фрагмент текста.') }}</template>
        <template v-else-if="!results?.total">{{ t('Ничего не найдено') }}</template>
        <template v-else>{{ t('Найдено: {count}', { count: results.total }) }}</template>
      </p>
      <div ref="list" class="results" id="search-results" role="listbox" :aria-label="t('Глобальный поиск')">
        <button v-for="(hit, index) in results?.hits" :key="index" :id="'search-hit-' + index" type="button"
          class="hit" role="option" tabindex="-1" :aria-selected="active === index" :disabled="opening"
          @mousedown.prevent @click="select(hit)">
          <IonIcon :icon="categories[hit.target.kind].icon" aria-hidden="true" />
          <span>
            <small>
              {{ t(categories[hit.target.kind].label) }}<template v-if="hit.context"> · {{ hit.context }}</template>
              <span v-if="hit.occurrence" class="occurrence">{{ hit.occurrence.number }} / {{ hit.occurrence.total }}</span>
            </small>
            <strong v-if="hit.target.title">{{ hit.heading[0] }}<mark>{{ hit.heading[1] }}</mark>{{ hit.heading[2] }}</strong>
            <strong v-else>{{ t('Без названия') }}</strong>
            <span v-if="hit.snippet" class="snippet">{{ hit.snippet[0] }}<mark>{{ hit.snippet[1] }}</mark>{{ hit.snippet[2] }}</span>
          </span>
        </button>
      </div>
      <button v-if="results && results.hits.length < results.total" type="button" class="more"
        @click="run(results.hits.length + pageSize)">{{ t('Показать ещё') }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.global-search {
  position: fixed;
  inset: max(8dvh, env(safe-area-inset-top)) 0 auto;
  margin: 0 auto;
  padding: 0;
  width: min(41rem, calc(100vw - 1rem));
  max-width: none;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-lg);
  color: var(--nf-color-text);
  background: var(--nf-color-surface-raised);
  box-shadow: 0 18px 58px rgb(11 19 41 / 25%);
}
.global-search::backdrop { background: rgb(14 30 59 / 42%); }
.panel { display: flex; flex-direction: column; max-height: min(44rem, 82dvh); padding: .75rem; }
button { cursor: pointer; border: 0; background: transparent; color: inherit; }
.field, .filters { display: flex; align-items: center; gap: .5rem; }
.field { padding: .25rem .25rem .65rem .6rem; border-bottom: 1px solid var(--nf-color-border); }
ion-icon { flex: none; font-size: 1.35rem; color: var(--nf-color-primary); }
input { flex: 1; min-width: 0; padding: .5rem; color: inherit; background: transparent; border: 0; font-size: 1.15rem; }
input:focus { outline: none; }
.field:focus-within { border-color: var(--nf-color-primary); }
.close { display: grid; place-items: center; padding: .4rem; border-radius: 50%; }
.close ion-icon { color: var(--nf-color-text-muted); }
.filters { flex-wrap: wrap; gap: .25rem; padding: .65rem .1rem 0; }
.filters button, .more, .retry { font-size: .875rem; padding: .45rem .7rem; border-radius: var(--nf-radius-pill); font-weight: 600; }
.filters button:hover, .close:hover, .hit:hover { background: var(--nf-color-surface-muted); }
.filters button[aria-pressed="true"], .more { color: var(--nf-color-primary); background: var(--nf-color-primary-soft); }
.retry { color: var(--nf-color-primary); text-decoration: underline; }
p, small { color: var(--nf-color-text-muted); font-size: .84rem; }
p { margin: .85rem .75rem .45rem; }
.results { overflow: auto; overscroll-behavior: contain; }
.hit {
  display: grid;
  width: 100%;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: .85rem;
  padding: .75rem;
  border-radius: var(--nf-radius-sm);
  text-align: left;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.hit[aria-selected="true"] { background: var(--nf-color-primary-soft); }
.hit ion-icon { margin-top: .15rem; }
.hit > span { display: grid; gap: .18rem; }
.hit small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.occurrence { margin-left: .4rem; color: var(--nf-color-primary); font-variant-numeric: tabular-nums; }
.snippet { font-size: .9rem; }
mark { background: color-mix(in srgb, var(--nf-color-warning) 32%, transparent); color: inherit; }
.more { align-self: center; margin-top: .4rem; }
@media (max-width: 35rem), (max-height: 32rem) {
  .global-search { top: calc(.5rem + env(safe-area-inset-top)); }
  .panel { max-height: calc(100dvh - 1.5rem - env(safe-area-inset-top) - env(safe-area-inset-bottom)); padding: .5rem; overflow: auto; }
  .filters button { font-size: .8rem; padding: .5rem; }
  .results:not(:empty) { min-height: 5rem; }
}
</style>
