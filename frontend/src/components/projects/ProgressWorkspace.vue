<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { IonIcon, IonSpinner } from '@ionic/vue'
import { addCircleOutline, checkmarkCircleOutline, chevronDownOutline, layersOutline, trashOutline } from 'ionicons/icons'

import FriendlyStatus from '@/components/settings/FriendlyStatus.vue'
import { useLocaleStore } from '@/stores/locale'
import { displayedStreak, maxActivitySymbols, validThreshold } from '@/core/progress/streakPreferences'
import { normalizeProgressTotal } from '@/core/progress/calculations'
import { UNIT_FACTORS } from '@/core/projects/units'
import type { ProgressCreate, ProgressEntry, Project } from '@/types/api'
import type { SyncSummary } from '@/types/integrations'
import { convertProjectUnit } from '@/utils/projectPlanning'

const props = withDefaults(
  defineProps<{
    project: Project
    activityThreshold?: number
    busy: boolean
    readOnly?: boolean
    submitting?: boolean
    fixedStageId?: string | null
    syncs?: SyncSummary[]
    textSymbols?: Record<string, number>
    error?: string | null
  }>(),
  { submitting: false, syncs: () => [], textSymbols: () => ({}), error: null, fixedStageId: null },
)

const emit = defineEmits<{
  record: [payload: ProgressCreate]
  remove: [entryId: string, stageId?: string]
}>()

const selectedEntityId = defineModel<string>({ default: '' })
const locale = useLocaleStore()
const t = locale.translate
const newTotal = ref('')
const editedSymbols = ref('')
const validationError = ref<string | null>(null)
const validationSummary = ref<HTMLElement | null>(null)

const selectedEntity = computed<Project>(() => {
  if (props.fixedStageId) {
    return props.project.stages.find((stage) => stage.id === props.fixedStageId) ?? props.project
  }
  if (!selectedEntityId.value) return props.project
  return props.project.stages.find((stage) => stage.id === selectedEntityId.value) ?? props.project
})
const sharedProject = computed(() => props.project.name === 'Общий проект')
const completed = computed(() => props.project.status === 'завершен' || selectedEntity.value.status === 'завершен')
const lifecycleReadOnly = computed(() => props.readOnly || sharedProject.value || completed.value)
const showEntryControls = computed(() => !props.readOnly || completed.value)
const manualForm = computed(() => showEntryControls.value && selectedEntity.value.work_method === 'manual')
const chooseHistory = computed(() => !props.fixedStageId && props.project.stages.length > 1)
const entries = computed(() => [...selectedEntity.value.progress_entries].reverse())
const fractionDigits = computed(() => (props.project.unit === 'symbols' ? 0 : 2))
const selectedStageId = computed(() =>
  selectedEntity.value.id === props.project.id ? undefined : selectedEntity.value.id,
)
const manualEntryLocked = computed(() => lifecycleReadOnly.value || selectedEntity.value.work_method !== 'manual')
const canRecordEdit = computed(() => props.activityThreshold !== undefined && !manualEntryLocked.value
  && props.project.status === 'активен' && selectedEntity.value.status === 'активен'
  && !!displayedStreak(props.project, selectedStageId.value ? selectedEntity.value : null, props.activityThreshold))
const textSymbols = computed(() => selectedEntity.value.work_method === 'app'
  ? props.textSymbols[selectedEntity.value.id] : undefined)
const volumeRecorded = computed(() => {
  const symbols = textSymbols.value
  // Equal length alone cannot rule out pending edits in activity mode.
  if (symbols === undefined || props.activityThreshold !== undefined || lifecycleReadOnly.value) return false
  const { unit, total, progress_entries } = selectedEntity.value
  if (!symbols && !progress_entries.length) return false
  const volume = unit === 'author_list' ? symbols / UNIT_FACTORS.author_list : convertProjectUnit(symbols, 'symbols', unit)
  return Math.abs(volume - total) < 0.009
})
const entryNote = computed(() => {
  if (completed.value) return t(sharedProject.value
    ? 'Завершённый проект или источник доступен только для просмотра.'
    : 'Завершённый проект или этап доступен только для просмотра.')
  if (sharedProject.value) return t('Прогресс Общего проекта обновляется через синхронизацию.')
  if (props.readOnly) return t('Только просмотр')
  if (selectedEntity.value.work_method === 'sync') return t('Включена синхронизация. Ручная запись прогресса недоступна.')
  if (selectedEntity.value.work_method === 'app') {
    return volumeRecorded.value ? t('Объём уже учтён') : t('Записи добавляются в редакторе')
  }
  return null
})

function numberFrom(value: string | number): number {
  return Number(String(value).replace(',', '.'))
}

function emitProgress(total: number, edited?: number): void {
  const heads = selectedEntity.value.progress_heads
  emit('record', {
    new_total: total,
    stage_id: selectedStageId.value ?? null,
    ...(heads === undefined ? {} : { expected_heads: [...heads] }),
    ...(edited === undefined ? {} : { edited_symbols: edited }),
  })
}

async function recordEdit(): Promise<void> {
  if (props.busy || !canRecordEdit.value) return
  const edited = numberFrom(editedSymbols.value)
  if (!validThreshold(edited)) {
    validationError.value = t('Укажите целое число символов от 1 до {max}.', { max: locale.formatNumber(maxActivitySymbols) })
    await nextTick()
    validationSummary.value?.focus()
    return
  }
  validationError.value = null
  emitProgress(selectedEntity.value.total, edited)
}

async function record(): Promise<void> {
  if (props.busy || manualEntryLocked.value) return
  const rawTotal = numberFrom(newTotal.value)
  const total = Number.isFinite(rawTotal) && rawTotal >= 0
    ? normalizeProgressTotal(rawTotal, selectedEntity.value.unit)
    : rawTotal
  validationError.value = null
  if (!Number.isFinite(total) || total < 0) {
    validationError.value = t('Новое общее значение не может быть отрицательным.')
  } else if (Math.abs(total - selectedEntity.value.total) < 0.000001) {
    validationError.value = t('Введите значение, отличающееся от текущего.')
  }
  if (validationError.value) {
    await nextTick()
    validationSummary.value?.focus()
    return
  }
  emitProgress(total)
}

function requestRemove(entry: ProgressEntry): void {
  if (props.busy || lifecycleReadOnly.value) return
  const prompt = t('Удалить эту запись прогресса? Итоговое значение будет пересчитано.')
    + (selectedEntity.value.progress_heads === undefined ? '' : `\n\n${t('Последующие действия будут перенесены явно. Оригинальная история останется сохранённой.')}`)
  if (!window.confirm(prompt)) return
  validationError.value = null
  emit('remove', entry.id, selectedStageId.value)
}

watch(
  () => [selectedEntity.value.id, selectedEntity.value.total, entries.value[0]?.id] as const,
  ([, total]) => {
    newTotal.value = String(total)
    editedSymbols.value = ''
    validationError.value = null
  },
  { immediate: true },
)
</script>

<template>
  <section class="progress-workspace" aria-labelledby="progress-workspace-heading">
    <h2 v-if="manualForm" id="progress-workspace-heading">{{ t('Запись прогресса') }}</h2>
    <div v-else class="history-heading">
      <h2 id="progress-workspace-heading">{{ t('История') }}</h2>
      <span>{{ t('Записей') }}: {{ locale.formatNumber(entries.length, 0) }}</span>
    </div>

    <div class="progress-body">
      <div class="progress-entry-layout" :class="{ 'history-intro': !manualForm && entries.length }">
        <form v-if="manualForm || chooseHistory" class="progress-entry-form" novalidate @submit.prevent="record">
          <div v-if="manualForm" class="progress-entry-heading">
            <h3>{{ t('Новая запись:') }}</h3>
          </div>
          <div class="progress-entry-fields">
            <div v-if="manualForm">
              <span>{{ t('Текущее значение') }}</span>
              <strong>{{ locale.formatNumber(selectedEntity.total, fractionDigits) }}</strong>
            </div>
            <label v-if="project.stages.length && !fixedStageId" class="progress-stage-select" for="progress-entity">
              <span>{{ t(sharedProject ? 'Источник' : 'Этап') }}</span>
              <span class="progress-stage-select__control">
                <IonIcon :icon="layersOutline" aria-hidden="true" />
                <select id="progress-entity" v-model="selectedEntityId" :disabled="busy">
                  <option v-for="stage in project.stages" :key="stage.id" :value="stage.id">
                    {{ stage.name }}{{ stage.status === 'завершен' ? ` — ${t('завершён')}` : '' }}
                  </option>
                </select>
                <IonIcon class="progress-stage-select__arrow" :icon="chevronDownOutline" aria-hidden="true" />
              </span>
            </label>
            <label v-if="manualForm" for="progress-new-total">
              <span>{{ t('Новое общее значение') }}</span>
              <input
                id="progress-new-total"
                v-model="newTotal"
                type="number"
                min="0"
                step="any"
                inputmode="decimal"
                :disabled="busy || manualEntryLocked"
              />
            </label>
            <button v-if="manualForm" class="nf-button" type="submit" :disabled="busy || manualEntryLocked">
              <IonSpinner v-if="submitting" name="crescent" aria-hidden="true" />
              <IonIcon v-else :icon="addCircleOutline" aria-hidden="true" />
              {{ submitting ? t('Сохраняем…') : t('Записать') }}
            </button>
          </div>
        </form>
        <form v-if="canRecordEdit" class="progress-entry-form edit-entry" novalidate @submit.prevent="recordEdit">
          <label for="progress-edited-symbols">
            <span>{{ t('Отредактировано символов') }}</span>
            <input id="progress-edited-symbols" v-model="editedSymbols" type="number" min="1"
              :max="maxActivitySymbols" step="1" inputmode="numeric" :disabled="busy" aria-describedby="edit-entry-hint" />
          </label>
          <button class="nf-button nf-button--secondary" type="submit" :disabled="busy">{{ t('Записать редактуру') }}</button>
          <small id="edit-entry-hint">{{ t('Запишите правки, если объём текста не изменился. Они учитываются только в активности.') }}</small>
        </form>
        <div v-if="entryNote" class="entry-summary">
          <div v-if="textSymbols !== undefined" class="document-summary">
            <span>{{ t('Текст документа') }}</span>
            <strong>{{ locale.formatNumber(textSymbols, 0) }} {{ locale.formatUnit('symbols', textSymbols) }}</strong>
          </div>
          <p class="read-only-note">
            <IonIcon v-if="volumeRecorded" :icon="checkmarkCircleOutline" aria-hidden="true" />
            {{ entryNote }}
          </p>
        </div>

        <div v-if="validationError || error" class="progress-feedback">
          <p v-if="validationError" ref="validationSummary" class="feedback-error" role="alert" tabindex="-1">
            {{ validationError }}
          </p>
          <FriendlyStatus v-else-if="error?.startsWith('progress_')" :code="error" subsystem="sync" role="alert" />
          <p v-else-if="error" class="feedback-error" role="alert">{{ error }}</p>
        </div>
      </div>

      <div v-if="manualForm" class="history-heading">
        <h3>{{ t('История') }}</h3>
        <span>{{ t('Записей') }}: {{ locale.formatNumber(entries.length, 0) }}</span>
      </div>
      <div v-if="entries.length" class="history-table-wrap">
        <table class="history-table">
          <caption class="visually-hidden">{{ t('История прогресса для «{name}»', { name: selectedEntity.name }) }}</caption>
          <thead>
            <tr>
              <th scope="col">{{ t('Дата') }}</th>
              <th scope="col">{{ t('Изменение') }}</th>
              <th scope="col">{{ t('Итого') }}</th>
              <th scope="col"><span class="visually-hidden">{{ t('Действия') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in entries" :key="entry.id">
              <td>{{ locale.formatDate(entry.writing_day ?? entry.created_at) }}</td>
              <td v-if="entry.edited_symbols && !entry.added" class="history-edit">
                {{ t('Редактура') }} · {{ locale.formatNumber(entry.edited_symbols, 0) }} {{ locale.formatUnit('symbols', entry.edited_symbols) }}
              </td>
              <td v-else :class="entry.added < 0 ? 'negative-value' : 'positive-value'">
                {{ entry.added > 0 ? '+' : '' }}{{ locale.formatNumber(entry.added, fractionDigits) }}
              </td>
              <td>{{ locale.formatNumber(entry.new_total, fractionDigits) }}</td>
              <td class="history-action-cell">
                <button
                  class="history-delete"
                  type="button"
                  :aria-label="t('Удалить запись от {date}', { date: locale.formatDate(entry.writing_day ?? entry.created_at) })"
                  :disabled="busy || lifecycleReadOnly"
                  @click="requestRemove(entry)"
                >
                  <IonIcon :icon="trashOutline" aria-hidden="true" />
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="empty-history">{{ t('Записей прогресса пока нет.') }}</p>
    </div>
  </section>
</template>

<style scoped>
.progress-workspace {
  display: flex; flex-direction: column; min-width: 0;
  color: var(--nf-color-text);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
h2 { margin: 0; font-size: 1.3rem; font-weight: 650; }
.progress-workspace > :is(h2, .history-heading) { margin-bottom: .65rem; }
.progress-body { container-type: inline-size; display: flex; flex-direction: column; min-width: 0; }
.progress-entry-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: .5rem; align-items: start; }
.progress-entry-form, .entry-summary, .history-table-wrap {
  border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-md); background: var(--nf-color-surface);
}
.entry-summary {
  display: flex; flex-wrap: wrap; align-items: center;
  gap: .3rem .85rem; padding: .55rem .75rem; color: var(--nf-color-text-muted); font-size: .8125rem; line-height: 1.35;
}
.history-intro .entry-summary:last-child { border-bottom: 0; border-radius: var(--nf-radius-md) var(--nf-radius-md) 0 0; }
.history-intro:has(> .entry-summary:last-child) + .history-table-wrap { border-top-left-radius: 0; border-top-right-radius: 0; }
.document-summary { display: flex; align-items: baseline; flex-wrap: wrap; gap: .15rem .5rem; }
.document-summary strong { color: var(--nf-color-text); font-size: .9rem; }
.read-only-note { display: flex; align-items: center; gap: .4rem; margin: 0; }
.read-only-note ion-icon { flex: none; font-size: 1.1rem; color: var(--nf-color-success); }
.progress-entry-form { display: grid; gap: .5rem; padding: .75rem; }
.edit-entry { grid-template-columns: minmax(0, 1fr) auto; align-items: end; }
.edit-entry label { display: grid; gap: var(--nf-space-1); }
.edit-entry small { grid-column: 1 / -1; color: var(--nf-color-text-muted); }
.progress-entry-heading { display: flex; align-items: end; }
.progress-entry-form h3, .history-heading h3 { margin: 0; font-size: 1rem; font-weight: 650; }
.progress-entry-fields { display: grid; grid-template-columns: minmax(7rem, .8fr) minmax(11rem, 1.3fr) auto; gap: .6rem; align-items: end; }
.progress-entry-fields:has(.progress-stage-select) { grid-template-columns: minmax(7rem, .8fr) minmax(9rem, 1fr) minmax(11rem, 1.3fr) auto; }
.progress-entry-fields > div,
.progress-entry-fields label,
.progress-stage-select { display: grid; gap: var(--nf-space-1); }
.progress-entry-form span { color: var(--nf-color-text-muted); font-size: 0.75rem; font-weight: 700; }
.progress-stage-select { min-width: 0; }
.progress-stage-select:only-child { grid-column: 1 / -1; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: .75rem; }
.progress-entry-form:has(.progress-stage-select:only-child) { padding: 0; background: none; border: 0; }
.progress-stage-select__control { display: grid; position: relative; grid-template-columns: auto minmax(0, 1fr) auto; gap: var(--nf-space-2); align-items: center; min-height: 2.75rem; padding: 0 0.7rem; border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface-raised); color: var(--nf-color-primary); transition: border-color 140ms ease, box-shadow 140ms ease; }
.progress-stage-select__control:focus-within { border-color: var(--nf-color-primary); box-shadow: 0 0 0 3px var(--nf-color-primary-soft); }
.progress-stage-select__control > :first-child { font-size: 1rem; }
.progress-stage-select select { width: 100%; min-width: 0; min-height: 2.5rem; padding: 0; border: 0; appearance: none; background: transparent; color: var(--nf-color-text); font: inherit; font-size: 0.9rem; font-weight: 700; outline: 0; }
.progress-stage-select select:disabled { color: var(--nf-color-text-muted); cursor: not-allowed; }
.progress-stage-select__arrow { color: var(--nf-color-text-muted); font-size: 0.9rem; pointer-events: none; }
.progress-entry-form strong { min-height: 2.75rem; padding: .65rem 0; color: var(--nf-color-text); font-size: 1rem; }
.progress-entry-form input { min-width: 0; width: 100%; min-height: 2.75rem; padding: .55rem .7rem; border: 1px solid var(--nf-color-border); border-radius: var(--nf-radius-sm); background: var(--nf-color-surface-raised); color: var(--nf-color-text); }
.progress-entry-form input:focus-visible { border-color: var(--nf-color-primary); box-shadow: 0 0 0 3px var(--nf-color-primary-soft); outline: 0; }
.progress-feedback p { margin: 0; padding: var(--nf-space-3); border-radius: var(--nf-radius-sm); font-size: 0.85rem; }
.feedback-error { background: color-mix(in srgb, var(--nf-color-danger) 10%, var(--nf-color-surface)); color: var(--nf-color-danger); }
.history-heading { display: flex; gap: .65rem; align-items: baseline; }
.progress-entry-layout + .history-heading { margin: .85rem 0 .45rem; }
.history-intro:has(.progress-feedback) { margin-bottom: .5rem; }
.history-heading span { color: var(--nf-color-text-muted); font-size: .8125rem; }
.history-table-wrap {
  max-height: min(21rem, 48vh); overflow: auto; overscroll-behavior: contain;
  scroll-padding-block-start: 1.8rem;
}
@container activity-pair (min-width: 59rem) {
  .progress-body { flex: 1; }
  /* The metrics size the shared row. Only the list inside it scrolls. */
  .history-table-wrap { flex: 1 1 0; min-height: min(12rem, 40vh); max-height: none; }
}
.history-table {
  width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0;
  font-size: .875rem; line-height: 1.35;
}
.history-table th, .history-table td {
  padding: .08rem .75rem; text-align: end; vertical-align: middle;
  border-bottom: 1px solid color-mix(in srgb, var(--nf-color-border) 52%, transparent);
}
.history-table th {
  position: sticky; top: 0; z-index: 1; padding-block: .35rem;
  background: color-mix(in srgb, var(--nf-color-surface-muted) 65%, var(--nf-color-surface));
  color: var(--nf-color-text-muted); font-size: .78rem; font-weight: 600;
}
.history-table :is(th, td):first-child { text-align: start; }
.history-table th:first-child { width: 32%; }
.history-table th:last-child { width: 3.25rem; }
.history-table td.history-action-cell { padding-inline: 0 .4rem; }
.history-table tbody tr:last-child td { border-bottom: 0; }
.history-table tbody tr:is(:hover, :focus-within) { background: color-mix(in srgb, var(--nf-color-primary) 5%, transparent); }
.positive-value { color: color-mix(in srgb, var(--nf-color-success) 68%, var(--nf-color-text)); font-weight: 600; }
.negative-value { color: color-mix(in srgb, var(--nf-color-danger) 78%, var(--nf-color-text)); font-weight: 600; }
.history-edit { color: var(--nf-color-text-muted); font-size: .8125rem; }
.history-delete {
  display: grid; place-items: center; width: 1.8rem; height: 1.7rem; margin-inline-start: auto; padding: 0;
  border: 0; border-radius: var(--nf-radius-sm); background: transparent; color: var(--nf-color-text-muted);
  font-size: 1rem; cursor: pointer;
}
.history-delete:is(:hover, :focus-visible):not(:disabled) {
  background: color-mix(in srgb, var(--nf-color-danger) 10%, transparent); color: var(--nf-color-danger);
}
.history-delete:focus-visible { outline-offset: -2px; }
.history-delete:disabled { opacity: 0.4; cursor: not-allowed; }
.empty-history { margin: 0; padding: 1rem; border: 1px dashed var(--nf-color-border); border-radius: var(--nf-radius-md); color: var(--nf-color-text-muted); font-size: .875rem; }

@media (pointer: coarse) {
  .history-delete { width: 2.75rem; height: 2.75rem; }
}
@container (max-width: 45rem) {
  .progress-entry-fields, .progress-entry-fields:has(.progress-stage-select) { grid-template-columns: minmax(0, 1fr) auto; }
  .progress-entry-fields > div { grid-column: 1 / -1; display: flex; align-items: baseline; gap: .5rem; }
  .progress-entry-form strong { min-height: 0; padding: 0; }
  .progress-stage-select { grid-column: 1 / -1; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: .75rem; }
  .progress-entry-heading { display: none; }
}
@container (max-width: 32rem) {
  .history-table { font-size: .84rem; }
  .history-table th, .history-table td { padding-inline: .35rem; }
  .history-table th:last-child { width: 3rem; }
  .history-table td.history-action-cell { padding-inline-end: .25rem; }
  .history-table th, .history-edit { font-size: .75rem; }
}
@container (max-width: 24rem) {
  .progress-entry-fields, .progress-entry-fields:has(.progress-stage-select), .edit-entry { grid-template-columns: minmax(0, 1fr); }
}
</style>
