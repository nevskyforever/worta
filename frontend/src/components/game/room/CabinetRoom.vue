<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import {
  chevronBackOutline, chevronForwardOutline, cubeOutline, moonOutline, refreshOutline, sunnyOutline,
} from 'ionicons/icons'

import { useLocaleStore } from '@/stores/locale'
import type { CabinetRelic } from '@/types/game'
import { type CabinetBook, nightAtOpening, relicSlots, shelfSize } from './library'
import type { RoomHit, RoomMode, RoomScene } from './types'

const props = defineProps<{ relics: ReadonlyMap<string, CabinetRelic>; journeys: CabinetBook[] }>()
const emit = defineEmits<{ relic: [key: string]; book: [book: CabinetBook]; library: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const stage = ref<HTMLElement>()
const canvas = ref<HTMLCanvasElement>()
const failed = ref(false)
const ready = ref(false)
const hits = shallowRef<readonly RoomHit[]>([])
const page = ref(0)
const finished = computed(() => props.journeys.filter(book => book.reached === 100))
const pages = computed(() => Math.ceil(finished.value.length / shelfSize))
const shelf = computed(() => finished.value.slice(page.value * shelfSize, (page.value + 1) * shelfSize))
const deskBook = computed(() => {
  const active = props.journeys.filter(book => book.reached < 100)
  return active.reduce<CabinetBook | undefined>((top, book) =>
    !top || book.reached > top.reached ? book : top, undefined) ?? finished.value.at(-1)
})

const home = { angle: 29, elev: 20, close: false }
const night = nightAtOpening(new Date())
const view = reactive({ ...home, night, lamp: night, moving: false })
const slots = computed(() => relicSlots.map(key => props.relics.get(key)))
const mode = computed<RoomMode>(() => ({
  ...view,
  unlocked: slots.value.map(relic => !!relic?.unlocked),
  books: shelf.value.map(book => book.title),
}))

const recent = ref<string[]>([])
let highlightTimer: ReturnType<typeof setTimeout> | undefined
function highlight(key: string) {
  recent.value = [...recent.value, key]
  clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => { recent.value = [] }, 3200)
}

watch(finished, (books, previous) => {
  const known = new Set(previous.map(book => book.owner_key))
  const added = books.findIndex(book => !known.has(book.owner_key))
  if (added >= 0) {
    page.value = Math.floor(added / shelfSize)
    highlight('m' + (added % shelfSize))
  } else {
    page.value = Math.min(page.value, Math.max(0, pages.value - 1))
  }
})
watch(() => mode.value.unlocked, (current, previous) => {
  current.forEach((value, i) => { if (value && !previous[i]) highlight('r' + i) })
})

let scene: RoomScene | undefined
let observer: ResizeObserver | undefined
let frame = 0
let generation = 0
let disposed = false
function release() {
  generation++
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  scene?.dispose()
  scene = undefined
}
function showFallback() {
  if (disposed) return
  failed.value = true
  ready.value = false
  hits.value = []
  release()
}
function render() {
  frame = 0
  if (!scene || !canvas.value?.clientWidth) return
  try {
    hits.value = scene.render(mode.value)
    ready.value = true
  } catch {
    showFallback()
  }
}
function schedule() {
  if (!frame && scene) frame = requestAnimationFrame(render)
}
async function load() {
  if (disposed) return
  if (!window.WebGL2RenderingContext) return showFallback()
  const token = ++generation
  try {
    const { createRoomScene } = await import('./scene')
    if (token !== generation || !canvas.value) return
    scene = createRoomScene(canvas.value)
    failed.value = false
    schedule()
  } catch {
    if (token === generation) showFallback()
  }
}

onMounted(() => {
  if (window.ResizeObserver && stage.value) {
    observer = new ResizeObserver(schedule)
    observer.observe(stage.value)
  } else window.addEventListener('resize', schedule)
  void load()
})
watch(mode, schedule)
onBeforeUnmount(() => {
  disposed = true
  observer?.disconnect()
  window.removeEventListener('resize', schedule)
  clearTimeout(highlightTimer)
  release()
})

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
function turn(angle: number) {
  view.angle = view.close ? clamp(angle, -14, 30) : clamp(angle, 0, 57)
}
function rotate(dir: number) {
  turn(view.angle + dir * (view.close ? 9 : 15))
}
function resetCamera() {
  Object.assign(view, home)
}
function zoom() {
  if (view.close) resetCamera()
  else Object.assign(view, { close: true, angle: 8, elev: 8 })
}
function switchTime() {
  view.night = !view.night
  view.lamp = view.night
}

let drag: { id: number; x: number; y: number; angle: number; elev: number } | undefined
let suppressClick = false
function pointerDown(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0) return
  suppressClick = false
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, angle: view.angle, elev: view.elev }
}
function pointerMove(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId || !stage.value) return
  const dx = event.clientX - drag.x
  const dy = event.clientY - drag.y
  if (!view.moving && Math.abs(dx) + Math.abs(dy) < 5) return
  if (!view.moving) {
    stage.value.setPointerCapture(event.pointerId)
    view.moving = true
    suppressClick = true
  }
  const width = Math.max(1, stage.value.clientWidth)
  turn(drag.angle - dx * 100 / width)
  view.elev = clamp(drag.elev + dy * 72 / width, view.close ? 3 : 10, view.close ? 16 : 35)
}
function pointerEnd(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return
  drag = undefined
  view.moving = false
}
function relicAt(key: string) {
  return slots.value[Number(key.slice(1))]
}
function bookAt(key: string) {
  return key === 'desk' ? deskBook.value : shelf.value[Number(key.slice(1))]
}
function label(key: string) {
  if (key === 'all') return t('Все рукописи')
  if (key === 'lamp') return t(view.lamp ? 'Выключить лампу' : 'Включить лампу')
  if (key.startsWith('r')) {
    const relic = relicAt(key)
    return relic?.unlocked ? t(relic.name ?? relic.key) : t('Неизвестная реликвия')
  }
  const book = bookAt(key)
  return book ? book.title + ' · ' + book.reached + '%' : t('Рабочий стол')
}
function activate(key: string, event: MouseEvent) {
  if (suppressClick && event.detail) return
  if (key === 'lamp') view.lamp = !view.lamp
  else if (key === 'all') emit('library')
  else if (key.startsWith('r')) {
    const relic = relicAt(key)
    if (relic) emit('relic', relic.key)
  } else {
    const book = bookAt(key)
    if (book) emit('book', book)
  }
}
const objects = computed(() => hits.value.filter(({ key }) => {
  if (key.startsWith('r')) return relicAt(key)
  if (key.startsWith('m') || key === 'desk') return bookAt(key)
  return true
}))
function position(hit: RoomHit) {
  return {
    left: hit.x * 100 + '%', top: hit.y * 100 + '%',
    width: hit.width * 100 + '%', height: hit.height * 100 + '%',
  }
}
</script>

<template>
  <section class="cabinet-room" :class="{ 'is-night': view.night, 'lamp-on': view.lamp }"
    :aria-label="t('Комната')" :data-page="page + 1"
    @keydown.left.prevent="rotate(-1)" @keydown.right.prevent="rotate(1)" @keydown.esc="resetCamera">
    <div v-show="!failed" class="room-stage" :class="{ moving: view.moving }" ref="stage"
      @pointerdown="pointerDown" @pointermove="pointerMove" @pointerup="pointerEnd"
      @pointercancel="pointerEnd" @lostpointercapture="pointerEnd" @pointerleave="!view.moving && pointerEnd($event)">
      <canvas ref="canvas" class="room-scene" aria-hidden="true"
        @webglcontextlost.prevent="showFallback" @webglcontextrestored="load" />
      <span v-if="!ready" class="room-loading" aria-hidden="true" />
      <button v-for="spot in objects" :key="spot.key" class="room-object" type="button"
        :class="{ recent: recent.includes(spot.key) }" :style="position(spot)"
        :aria-label="label(spot.key)" :data-object="spot.key"
        :aria-haspopup="spot.key === 'lamp' ? undefined : 'dialog'"
        :aria-pressed="spot.key === 'lamp' ? view.lamp : undefined"
        @click="activate(spot.key, $event)">
        <span class="room-tip" :class="{ below: spot.y < .21, edge: spot.x > .74, start: spot.x < .26 }"
          aria-hidden="true">{{ label(spot.key) }}</span>
      </button>
    </div>
    <div v-if="failed" class="room-missing">
      <p>{{ t('Трёхмерный вид недоступен. Все предметы доступны в списках.') }}</p>
      <button type="button" class="nf-button nf-button--secondary" @click="emit('library')">{{ t('Все рукописи') }}</button>
    </div>
    <div v-else-if="ready" class="room-tools">
      <div class="room-pad">
        <button type="button" data-action="left" :aria-label="t('Повернуть влево')" @click="rotate(-1)">
          <IonIcon aria-hidden="true" :icon="refreshOutline" class="reverse" />
        </button>
        <button type="button" data-action="home" :aria-label="t('Исходный ракурс')" @click="resetCamera">
          <IonIcon aria-hidden="true" :icon="cubeOutline" />
        </button>
        <button type="button" data-action="right" :aria-label="t('Повернуть вправо')" @click="rotate(1)">
          <IonIcon aria-hidden="true" :icon="refreshOutline" />
        </button>
      </div>
      <button type="button" data-action="zoom" :aria-pressed="view.close"
        :aria-label="t(view.close ? 'Показать комнату' : 'Приблизить шкафы')" @click="zoom">
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <circle cx="10.5" cy="10.5" r="7.5" />
          <path d="M16 16l5 5M7.5 10.5h6" />
          <path v-if="!view.close" d="M10.5 7.5v6" />
        </svg>
      </button>
      <button type="button" data-action="light" :aria-pressed="view.night"
        :aria-label="t(view.night ? 'Показать кабинет днём' : 'Показать кабинет ночью')" @click="switchTime">
        <IonIcon aria-hidden="true" :icon="view.night ? sunnyOutline : moonOutline" />
      </button>
    </div>
    <div v-if="ready && pages > 1" class="room-pad pagination" :aria-label="t('Книжный шкаф')" role="group">
      <button type="button" data-action="prev" :disabled="page === 0" :aria-label="t('Предыдущие книги')"
        @click="page--; recent = []"><IonIcon aria-hidden="true" :icon="chevronBackOutline" /></button>
      <span aria-live="polite">{{ locale.formatNumber(page + 1) }} / {{ locale.formatNumber(pages) }}</span>
      <button type="button" data-action="next" :disabled="page + 1 >= pages" :aria-label="t('Следующие книги')"
        @click="page++; recent = []"><IonIcon aria-hidden="true" :icon="chevronForwardOutline" /></button>
    </div>
  </section>
</template>

<style scoped src="./cabinet-room.css"></style>
