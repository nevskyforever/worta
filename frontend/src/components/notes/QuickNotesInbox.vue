<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { arrowForwardOutline, fileTrayOutline, searchOutline, trashOutline } from 'ionicons/icons'

import StatePanel from '@/components/ui/StatePanel.vue'
import { QuickNoteCleanupError, type QuickNotesRepository } from '@/core/repositories/notes'
import { onDataChange } from '@/services/dataChanges'
import { useLocaleStore } from '@/stores/locale'
import { useNotificationsStore } from '@/stores/notifications'
import type { QuickNote, QuickNoteTarget } from '@/types/notes'

const props = defineProps<{
  repository: QuickNotesRepository
  targets: QuickNoteTarget[]
  targetsLoading: boolean
  targetError?: string | null
}>()
const emit = defineEmits<{ moved: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const notifications = useNotificationsStore()
const notes = ref<QuickNote[]>([])
const loading = ref(false)
const failed = ref(false)
const busy = ref(false)
const query = ref('')
const selected = ref('')
const projectId = ref('')
const stageId = ref('')
const destination = computed(() => props.targets.find(project => project.id === projectId.value))
const canMove = computed(() => !props.targetsLoading && destination.value &&
  (!stageId.value || destination.value.stages.some(stage => stage.id === stageId.value)))
const visible = computed(() => {
  const match = query.value.trim().toLocaleLowerCase(locale.localeTag)
  return match ? notes.value.filter(note => note.content.toLocaleLowerCase(locale.localeTag).includes(match)) : notes.value
})
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.localeTag, { dateStyle: 'medium', timeStyle: 'short' }))
let sequence = 0
let refreshPending = false

async function load() {
  if (busy.value) {
    refreshPending = true
    return
  }
  const current = ++sequence
  loading.value = true
  failed.value = false
  try {
    const result = await props.repository.list()
    if (current !== sequence) return
    notes.value = result
    if (!result.some(item => item.id === selected.value)) select('')
  } catch {
    if (current === sequence) failed.value = true
  } finally {
    if (current === sequence) loading.value = false
  }
}

function select(id: string) {
  selected.value = id
  projectId.value = ''
  stageId.value = ''
}

async function apply(note: QuickNote, action: 'move' | 'delete') {
  if (busy.value || loading.value) return
  if (action === 'move' && (selected.value !== note.id || !canMove.value)) return
  if (action === 'delete' && !window.confirm(t('Удалить быструю заметку? Это действие нельзя отменить.'))) return
  busy.value = true
  try {
    if (action === 'move') {
      await props.repository.move(note, { projectId: projectId.value, stageId: stageId.value || null })
      notifications.success(t('Заметка перенесена.'))
      emit('moved')
    } else await props.repository.remove(note)
    notes.value = notes.value.filter(item => item.id !== note.id)
    if (selected.value === note.id) select('')
  } catch (reason) {
    if (reason instanceof QuickNoteCleanupError) {
      notifications.warning(t('Заметка уже в проекте. Обновите список и повторите перенос в то же место, если она осталась здесь.'))
    } else {
      notifications.error(action === 'move'
        ? t('Не удалось подтвердить перенос. Проверьте проект и повторите попытку.')
        : t('Не удалось удалить заметку. Повторите попытку.'))
    }
    refreshPending = true
  } finally {
    busy.value = false
    if (refreshPending) {
      refreshPending = false
      await load()
    }
  }
}

let unsubscribe: (() => void) | undefined
onMounted(() => {
  void load()
  unsubscribe = onDataChange(scope => {
    if (scope !== 'quick-notes') return
    query.value = ''
    void load()
  })
})
onBeforeUnmount(() => { ++sequence; unsubscribe?.() })
defineExpose({ load })
</script>

<template>
  <section class="inbox" :aria-label="t('Быстрые заметки')">
    <StatePanel v-if="loading" :title="t('Открываем заметки')" loading />
    <StatePanel v-else-if="failed" :title="t('Не удалось открыть заметки')">
      <button class="nf-button nf-button--secondary" type="button" @click="load">{{ t('Повторить загрузку') }}</button>
    </StatePanel>
    <StatePanel v-else-if="!notes.length" :icon="fileTrayOutline" :title="t('Быстрых заметок пока нет')"
      :message="t('Нажмите «Быстрая заметка» внизу экрана, чтобы записать мысль.')" />
    <template v-else>
      <label class="inbox-search">
        <IonIcon :icon="searchOutline" aria-hidden="true" />
        <input v-model="query" type="search" :placeholder="t('Поиск по заметкам')" :aria-label="t('Поиск по заметкам')" />
      </label>
      <p v-if="targetsLoading" role="status">{{ t('Загружаем проекты') }}</p>
      <p v-else-if="targetError" role="alert">{{ targetError }}</p>
      <p v-else-if="!targets.length" role="status">{{ t('Пока нет доступных проектов для переноса.') }}</p>
      <StatePanel v-if="!visible.length" :title="t('Ничего не найдено')" :icon="searchOutline" />
      <div v-else class="inbox-grid">
        <article v-for="note in visible" :key="note.id">
          <time :datetime="note.createdAt">{{ dateFormat.format(new Date(note.createdAt)) }}</time>
          <p class="inbox-text">{{ note.content }}</p>
          <form v-if="selected === note.id" @submit.prevent="apply(note, 'move')">
            <label>
              {{ t('Проект') }}
              <select v-model="projectId" required :disabled="busy || targetsLoading" @change="stageId = ''">
                <option disabled value="">{{ t('Выберите проект') }}</option>
                <option v-for="project in targets" :key="project.id" :value="project.id">{{ project.name }}</option>
              </select>
            </label>
            <label v-if="destination?.stages.length">
              {{ t('Этап') }}
              <select v-model="stageId" :disabled="busy">
                <option value="">{{ t('Весь проект') }}</option>
                <option v-for="stage in destination.stages" :key="stage.id" :value="stage.id">{{ stage.name }}</option>
              </select>
            </label>
            <footer>
              <button type="button" class="nf-button nf-button--quiet" :disabled="busy" @click="select('')">{{ t('Отмена') }}</button>
              <button type="submit" class="nf-button" :disabled="busy || !canMove">{{ t('Перенести') }}</button>
            </footer>
          </form>
          <footer v-else>
            <button type="button" class="nf-button nf-button--quiet" :disabled="busy" :aria-label="t('Удалить заметку')"
              :title="t('Удалить заметку')" @click="apply(note, 'delete')">
              <IonIcon :icon="trashOutline" aria-hidden="true" />
            </button>
            <button type="button" class="nf-button nf-button--secondary" :disabled="busy || targetsLoading || !targets.length"
              @click="select(note.id)">
              {{ t('Перенести') }} <IonIcon :icon="arrowForwardOutline" aria-hidden="true" />
            </button>
          </footer>
        </article>
      </div>
    </template>
  </section>
</template>

<style scoped>
.inbox-search, select { min-height: 3rem; padding: 0 var(--nf-space-3); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface); color: var(--nf-color-text); }
.inbox-search { display: flex; align-items: center; gap: var(--nf-space-2); max-width: 38rem; margin-bottom: var(--nf-space-4); }
.inbox-search input { width: 100%; min-width: 0; min-height: 2.8rem; border: 0; background: transparent; color: inherit; }
.inbox-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 20rem), 1fr)); gap: var(--nf-space-4); align-items: start; }
article { min-width: 0; padding: var(--nf-space-4); border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); background: var(--nf-color-surface); }
time, label { font-size: .85rem; color: var(--nf-color-text-muted); }
.inbox-text { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 17rem; overflow: auto; line-height: 1.55; }
form, form label { display: grid; min-width: 0; gap: var(--nf-space-2); }
select { width: 100%; min-width: 0; font-size: 1rem; }
footer { display: flex; flex-wrap: wrap; align-items: center; gap: var(--nf-space-2); justify-content: space-between; }
footer ion-icon { font-size: 1.15rem; }
</style>
