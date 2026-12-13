<script setup lang="ts">
import { nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { IonContent, IonHeader, IonIcon, IonModal, IonSpinner } from '@ionic/vue'
import { addOutline, closeOutline, trashOutline } from 'ionicons/icons'

import { useLocaleStore } from '@/stores/locale'
import { NOTE_COLORS } from './noteColors'
import type { NoteChecklistItem, ProjectNote, ProjectNotePatch } from '@/types/notes'

const props = withDefaults(
  defineProps<{
    open: boolean
    note: ProjectNote | null
    submitting?: boolean
    apiError?: string | null
    remoteNote?: ProjectNote | null
    autosave?: boolean
    autosaveStatus?: 'idle' | 'pending' | 'saving' | 'saved' | 'error'
  }>(),
  {
    submitting: false,
    apiError: null,
    autosave: false,
    autosaveStatus: 'idle',
  },
)

const emit = defineEmits<{
  close: []
  dismissed: []
  useCloud: [id: string]
  submit: [noteId: string, patch: ProjectNotePatch]
  autosave: [noteId: string, patch: ProjectNotePatch]
  autosaveStatus: [status: 'pending' | 'saving']
}>()

const locale = useLocaleStore()
const t = locale.translate
const contentEditor = ref<HTMLElement | null>(null)
const editorReady = ref(false)
const form = reactive({
  title: '',
  content: '',
  tags: '',
  color: 'default',
  checklist: [] as NoteChecklistItem[],
})
let autosaveTimer: ReturnType<typeof setTimeout> | undefined
let lastAutosaveSignature = ''

function signature(): string {
  return JSON.stringify([form.title, form.content, form.tags, form.color, form.checklist])
}

function createPatch(): ProjectNotePatch {
  const patch: ProjectNotePatch = {
    title: form.title,
    content: form.content,
    tags: normalizedTags(),
    color: form.color,
  }
  if (props.note?.source_type === 'project') patch.checklist = form.checklist.filter((item) => item.text.trim())
  return patch
}

function clearAutosave(): void {
  if (autosaveTimer) clearTimeout(autosaveTimer)
  autosaveTimer = undefined
}

function flushAutosave(): boolean {
  if (!props.autosave || !props.note || !editorReady.value) return false
  const current = signature()
  if (current === lastAutosaveSignature && props.autosaveStatus !== 'error') return false
  clearAutosave()
  lastAutosaveSignature = current
  emit('autosaveStatus', 'saving')
  emit('autosave', props.note.id, createPatch())
  return true
}

function reset(): void {
  const note = props.note
  editorReady.value = false
  form.title = note?.title ?? ''
  form.content = note?.content ?? ''
  form.tags = note?.tags.join(', ') ?? ''
  form.color = note?.color ?? 'default'
  form.checklist = note?.checklist.map((item) => ({ ...item })) ?? []
  void hydrateEditor()
}

async function hydrateEditor(): Promise<void> {
  await nextTick()
  const editor = contentEditor.value
  if (!props.open || !props.note || !editor) return
  if (props.note.source_type === 'mindmap' || props.note.content_format === 'plain') editor.textContent = form.content
  else editor.innerHTML = form.content
  editorReady.value = true
  lastAutosaveSignature = signature()
  editor.focus()
}

function contentChanged(event: Event): void {
  const target = event.currentTarget as HTMLElement
  form.content = (props.note?.source_type === 'mindmap' || props.note?.content_format === 'plain') ? target.innerText : target.innerHTML
}

function addChecklistItem(): void {
  form.checklist.push({ id: crypto.randomUUID(), text: '', checked: false })
}

function removeChecklistItem(index: number): void {
  form.checklist.splice(index, 1)
}

function normalizedTags(): string[] {
  return form.tags
    .split(/[,\n]/)
    .map((tag) => tag.trim().replace(/^#/, '').trim())
    .filter(Boolean)
}

function submit(): void {
  if (!props.note || props.submitting || !editorReady.value) return
  clearAutosave()
  emit('submit', props.note.id, createPatch())
}

function requestClose(): void {
  if (props.submitting) return
  if (flushAutosave()) return
  clearAutosave()
  emit('close')
}

function handleDismiss(): void {
  editorReady.value = false
  if (props.open) emit('close')
  emit('dismissed')
}

watch([() => props.open, () => props.note?.id], ([open]) => {
  clearAutosave()
  if (open) reset()
  else editorReady.value = false
}, { immediate: true })

watch(signature, () => {
  if (!props.autosave || !props.open || !props.note || !editorReady.value || props.submitting) return
  const current = signature()
  if (current === lastAutosaveSignature) return
  clearAutosave()
  emit('autosaveStatus', 'pending')
  autosaveTimer = setTimeout(() => {
    autosaveTimer = undefined
    if (!props.open || !props.note || !editorReady.value || props.submitting) return
    const next = signature()
    if (next === lastAutosaveSignature) return
    lastAutosaveSignature = next
    emit('autosaveStatus', 'saving')
    emit('autosave', props.note.id, createPatch())
  }, 700)
})

watch(() => props.submitting, (submitting) => {
  if (submitting && props.autosave) clearAutosave()
})

onBeforeUnmount(clearAutosave)
</script>

<template>
  <IonModal
    :is-open="open"
    css-class="note-editor-modal"
    :backdrop-dismiss="!submitting && autosaveStatus !== 'pending' && autosaveStatus !== 'saving' && autosaveStatus !== 'error'"
    :keyboard-close="!submitting && autosaveStatus !== 'pending' && autosaveStatus !== 'saving' && autosaveStatus !== 'error'"
    @did-present="hydrateEditor"
    @did-dismiss="handleDismiss"
  >
    <IonHeader class="note-dialog__header ion-no-border">
      <div>
        <p>{{ note?.source_type === 'mindmap' ? t('Заметка карты') : t('Карточка проекта') }}</p>
        <h2 id="note-editor-title">{{ t('Редактирование заметки') }}</h2>
      </div>
      <button
        class="note-dialog__close"
        type="button"
        :aria-label="t('Закрыть')"
        :disabled="submitting"
        @click="requestClose"
      >
        <IonIcon :icon="closeOutline" aria-hidden="true" />
      </button>
    </IonHeader>

    <IonContent class="note-dialog__content">
      <form class="note-form" @submit.prevent="!remoteNote && submit()">
        <section v-if="remoteNote" class="note-form__conflict" role="alert">
          <strong>{{ t('Есть конфликт изменений') }}</strong>
          <h4>{{ remoteNote.title || t('Без названия') }}</h4>
          <pre>{{ remoteNote.content }}</pre>
          <p>{{ remoteNote.tags.join(', ') }}</p>
          <p v-for="row in remoteNote.checklist" :key="row.id">{{ row.checked ? '☑' : '☐' }} {{ row.text }}</p>
          <button type="button" class="nf-button nf-button--secondary" :disabled="submitting"
            @click="emit('useCloud', remoteNote.id)">{{ t('Использовать облачную версию') }}</button>
        </section>
        <div v-else-if="apiError" class="note-form__error" role="alert">{{ apiError }}</div>
        <p v-if="autosave" class="note-form__autosave" role="status" aria-live="polite">
          <template v-if="autosaveStatus === 'pending'">{{ t('Есть несохранённые изменения.') }}</template>
          <template v-else-if="autosaveStatus === 'saving'">{{ t('Сохраняем…') }}</template>
          <template v-else-if="autosaveStatus === 'saved'">{{ t('Изменения сохранены.') }}</template>
          <template v-else-if="autosaveStatus === 'error'">{{ t('Не удалось сохранить изменения.') }}</template>
          <template v-else>{{ t('Изменения сохраняются автоматически.') }}</template>
        </p>

        <label class="note-field" for="note-title">
          <span>{{ t('Название') }}</span>
          <input
            id="note-title"
            v-model="form.title"
            name="title"
            maxlength="500"
            autocomplete="off"
          />
        </label>

        <div class="note-field">
          <span id="note-content-label">{{ t('Текст заметки') }}</span>
          <div
            ref="contentEditor"
            class="note-content-editor"
            :contenteditable="editorReady && !submitting"
            role="textbox"
            aria-multiline="true"
            aria-labelledby="note-content-label"
            @input="contentChanged"
          />
          <small v-if="note?.source_type === 'mindmap'">
            {{ t('Текст синхронизируется с плавающей заметкой на карте.') }}
          </small>
        </div>

        <label class="note-field" for="note-tags">
          <span>{{ t('Теги') }}</span>
          <input
            id="note-tags"
            v-model="form.tags"
            name="tags"
            autocomplete="off"
            :placeholder="t('Например: персонажи, глава 2')"
          />
          <small>{{ t('Разделяйте теги запятыми.') }}</small>
        </label>

        <label class="note-field" for="note-color">
          <span>{{ t('Цвет карточки') }}</span>
          <select id="note-color" v-model="form.color" name="color">
            <option v-for="color in NOTE_COLORS" :key="color.value" :value="color.value">
              {{ t(color.label) }}
            </option>
          </select>
        </label>

        <fieldset v-if="note?.source_type === 'project'" class="checklist-editor">
          <legend>{{ t('Чек-лист') }}</legend>
          <div v-for="(item, index) in form.checklist" :key="item.id" class="checklist-row">
            <input
              v-model="item.checked"
              type="checkbox"
              :aria-label="t('Отметить пункт выполненным')"
            />
            <input
              v-model="item.text"
              type="text"
              maxlength="2000"
              :aria-label="t('Текст пункта')"
            />
            <button
              class="note-dialog__icon-button"
              type="button"
              :aria-label="t('Удалить пункт')"
              @click="removeChecklistItem(index)"
            >
              <IonIcon :icon="trashOutline" aria-hidden="true" />
            </button>
          </div>
          <button class="nf-button nf-button--quiet" type="button" @click="addChecklistItem">
            <IonIcon :icon="addOutline" aria-hidden="true" />
            {{ t('Добавить пункт') }}
          </button>
        </fieldset>

        <div class="note-form__actions">
          <button class="nf-button nf-button--secondary" type="button" @click="requestClose">
            {{ t('Отмена') }}
          </button>
          <button v-if="remoteNote" class="nf-button" type="button" :disabled="submitting || !note || !editorReady" @click="submit">
            {{ t('Оставить версию этого устройства') }}
          </button>
          <button v-else class="nf-button" type="submit" :disabled="submitting || !note || !editorReady">
            <IonSpinner v-if="submitting" name="crescent" aria-hidden="true" />
            {{ submitting ? t('Сохраняем…') : t('Сохранить') }}
          </button>
        </div>
      </form>
    </IonContent>
  </IonModal>
</template>

<style scoped>
.note-dialog__header {
  display: flex;
  gap: var(--nf-space-4);
  align-items: flex-start;
  justify-content: space-between;
  padding: var(--nf-space-5) var(--nf-space-5) var(--nf-space-3);
  background: var(--nf-color-surface);
  color: var(--nf-color-text);
}

.note-dialog__header p,
.note-dialog__header h2 {
  margin: 0;
}

.note-dialog__header p {
  color: var(--nf-color-primary);
  font-size: 0.75rem;
  font-weight: 800;
  text-transform: uppercase;
}

.note-dialog__header h2 {
  margin-top: var(--nf-space-1);
  font-family: var(--nf-font-serif);
  font-size: 1.8rem;
}

.note-dialog__close,
.note-dialog__icon-button {
  display: inline-grid;
  width: 2.75rem;
  min-width: 2.75rem;
  height: 2.75rem;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: var(--nf-radius-sm);
  background: transparent;
  color: var(--nf-color-text-muted);
  cursor: pointer;
}

.note-dialog__content {
  --background: var(--nf-color-surface);
}

.note-form {
  display: grid;
  gap: var(--nf-space-5);
  padding: var(--nf-space-4) var(--nf-space-5)
    calc(var(--nf-space-6) + env(safe-area-inset-bottom));
}

.note-field {
  display: grid;
  gap: var(--nf-space-2);
  color: var(--nf-color-text);
  font-weight: 700;
}

.note-field input,
.note-field select,
.note-content-editor,
.checklist-row input[type='text'] {
  width: 100%;
  min-height: 2.75rem;
  padding: 0.7rem 0.8rem;
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-sm);
  background: var(--nf-color-surface-raised);
  color: var(--nf-color-text);
  font-weight: 400;
}

.note-content-editor {
  min-height: 12rem;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.note-field small {
  color: var(--nf-color-text-muted);
  font-size: 0.78rem;
  font-weight: 400;
}

.checklist-editor {
  display: grid;
  gap: var(--nf-space-3);
  margin: 0;
  padding: var(--nf-space-4);
  border: 1px solid var(--nf-color-border);
  border-radius: var(--nf-radius-md);
}

.checklist-editor legend {
  padding: 0 var(--nf-space-2);
  font-weight: 700;
}

.checklist-row {
  display: grid;
  grid-template-columns: 1.5rem minmax(0, 1fr) 2.75rem;
  gap: var(--nf-space-2);
  align-items: center;
}

.checklist-row input[type='checkbox'] {
  width: 1.25rem;
  height: 1.25rem;
}

.note-form__conflict {
  grid-column: 1 / -1;
  overflow-wrap: anywhere;
  padding: var(--nf-space-3);
  border: 1px solid var(--nf-color-primary);
}
.note-form__conflict pre { white-space: pre-wrap; max-height: 12rem; overflow: auto; }
.note-form__error {
  padding: var(--nf-space-3);
  border-radius: var(--nf-radius-sm);
  background: color-mix(in srgb, var(--nf-color-danger) 12%, transparent);
  color: var(--nf-color-danger);
}

.note-form__autosave { margin: 0; color: var(--nf-color-text-muted); font-size: 0.875rem; }

.note-form__actions {
  display: flex;
  gap: var(--nf-space-3);
  justify-content: flex-end;
  padding-top: var(--nf-space-3);
}

@media (min-width: 48rem) {
  :global(.note-editor-modal) {
    --width: min(48rem, calc(100vw - 3rem));
    --height: min(50rem, calc(100dvh - 3rem));
    --border-radius: var(--nf-radius-lg);
  }
}
</style>
