<script setup lang="ts">
import ProjectSyncControl from '@/components/settings/ProjectSyncControl.vue'
import PlanRevisionChoice from './PlanRevisionChoice.vue'
import { webProjectSyncKey } from '@/components/settings/projectSync'
import { computed, inject, nextTick, reactive, ref, watch } from 'vue'
import { IonContent, IonFooter, IonHeader, IonIcon, IonModal, IonSpinner, IonToolbar } from '@ionic/vue'
import { closeOutline } from 'ionicons/icons'

import { useLocaleStore } from '@/stores/locale'
import ProjectCoverEditor from '@/components/projects/ProjectCoverEditor.vue'
import type { Project, ProjectUpdate, UnitCode, WorkMethod } from '@/types/api'
import {
  automaticDailyGoal,
  automaticDeadlineAfterGoalChange,
  automaticEditedDeadline,
  convertProjectUnit,
  planningDate,
  todayIsoDate,
} from '@/utils/projectPlanning'

const props = withDefaults(
  defineProps<{
    cloudPlan?: boolean
    serverConflict?: boolean
    balanceEditable?: boolean
    recordedTotal?: (unit: UnitCode) => number | undefined
    open: boolean
    project: Project
    submitting?: boolean
    apiError?: string | null
    globalStreakEnabled?: boolean
    gameModeEnabled?: boolean
  }>(),
  {
    balanceEditable: true,
    submitting: false,
    apiError: null,
    globalStreakEnabled: false,
    gameModeEnabled: false,
  },
)

const emit = defineEmits<{
  close: []
  reconcile: []
  submit: [payload: ProjectUpdate]
}>()

const locale = useLocaleStore()
const t = locale.translate
const validationErrors = ref<string[]>([])
const nameInput = ref<HTMLInputElement | null>(null)
const errorSummary = ref<HTMLElement | null>(null)
const sourceUnit = ref<UnitCode>('symbols')
const planningUpdateInProgress = ref(false)
const sync = inject(webProjectSyncKey, null)
const paused = computed(() => sync?.enabled(props.project.id) === false)
const minimumDeadline = computed(() => props.project.planning_date ?? todayIsoDate())
const calculationDate = computed(() => planningDate(props.project.planning_date))
const form = reactive({
  name: '',
  unit: 'symbols' as UnitCode,
  goal: '',
  total: '',
  deadline: '',
  noDeadline: false,
  personalGoal: '',
  infinite: false,
  stagesEnabled: false,
  streakEnabled: false,
  autoFreeze: true,
  combineStageMindmaps: false,
  recalculatePlan: false,
  coverImage: null as string | null,
  workMethod: 'manual' as WorkMethod,
})

const canRecalculatePlan = computed(() => {
  const personalGoal = numberFrom(form.personalGoal)
  return Boolean(form.deadline)
    && Number.isFinite(personalGoal)
    && personalGoal > 0
    && Math.abs(
      personalGoal - convertProjectUnit(props.project.personal_goal, props.project.unit, form.unit),
    ) < 0.000001
})

const coverEdited = ref(false)

let baseline: typeof form
function fill(): void {
  const project = props.project
  form.name = project.name
  form.unit = project.unit
  sourceUnit.value = project.unit
  form.goal = project.goal === null ? '' : String(project.goal)
  form.total = String(project.total)
  form.deadline = project.deadline?.slice(0, 10) ?? ''
  form.noDeadline = !form.deadline
  // The legacy dialog treats a project without a deadline as having no daily plan.
  // Keep the form state in that same valid state when reopening such a project.
  form.personalGoal = form.noDeadline ? '0' : String(project.personal_goal)
  form.infinite = project.infinite
  form.stagesEnabled = project.stages_enabled
  form.streakEnabled = project.streak_enabled ?? project.streak_status !== 'Off'
  form.autoFreeze = project.auto_freeze ?? true
  form.combineStageMindmaps = project.combine_stage_mindmaps
  form.recalculatePlan = false
  coverEdited.value = false
  form.coverImage = project.cover_image
  form.workMethod = project.work_method
  validationErrors.value = []
  baseline = { ...form }
}

// The parent swaps in a newly authenticated project before the next render.
// Carry only fields actually changed by this editor into the review step.
async function reconcile(keepEdits: boolean) {
  const changes = Object.fromEntries(Object.entries(form).filter(([key, value]) =>
    key === 'coverImage' ? coverEdited.value : value !== baseline[key as keyof typeof form]))
  emit('reconcile')
  await nextTick()
  if (!props.open || props.serverConflict) return
  planningUpdateInProgress.value = true
  try {
    fill()
    if (keepEdits) {
      Object.assign(form, changes)
      coverEdited.value = 'coverImage' in changes
      sourceUnit.value = form.unit
    }
  } finally { planningUpdateInProgress.value = false }
  nameInput.value?.focus()
}

function numberFrom(value: string | number): number {
  return Number(String(value).replace(',', '.'))
}

function updateDailyGoal(): void {
  if (planningUpdateInProgress.value || form.infinite || form.noDeadline) return
  planningUpdateInProgress.value = true
  try {
  const addedToday = convertProjectUnit(
    props.project.added_today, props.project.unit, form.unit,
  )
  const dailyGoal = automaticDailyGoal(
    numberFrom(form.goal), numberFrom(form.total), form.deadline, form.unit,
    calculationDate.value, addedToday,
  )
  if (dailyGoal !== null) form.personalGoal = String(dailyGoal)
  } finally {
    planningUpdateInProgress.value = false
  }
}

function planValue(value: number | null): number | null {
  return value === null ? null : convertProjectUnit(value, props.project.unit, form.unit)
}

function updateDeadline(): void {
  if (planningUpdateInProgress.value || form.infinite || form.noDeadline) return
  planningUpdateInProgress.value = true
  try {
  const deadline = automaticEditedDeadline({
    goal: numberFrom(form.goal),
    total: numberFrom(form.total),
    dailyGoal: numberFrom(form.personalGoal),
    todayGoal: planValue(props.project.today_goal),
    previousDailyGoal: planValue(props.project.plan_daily_goal),
    recalculate: form.recalculatePlan,
    today: calculationDate.value,
  })
  if (deadline !== null) form.deadline = deadline
  } finally {
    planningUpdateInProgress.value = false
  }
}

function updatePlanFromTotal(): void {
  if (numberFrom(form.personalGoal) > 0) updateDeadline()
  else updateDailyGoal()
}

function updatePlanFromGoal(): void {
  if (planningUpdateInProgress.value && props.cloudPlan) return
  const personalGoal = numberFrom(form.personalGoal)
  if (personalGoal <= 0) {
    updateDailyGoal()
    return
  }
  const deadline = automaticDeadlineAfterGoalChange({
    goal: numberFrom(form.goal),
    total: numberFrom(form.total),
    dailyGoal: personalGoal,
    todayGoal: planValue(props.project.today_goal),
    recalculate: form.recalculatePlan,
    today: calculationDate.value,
  })
  if (deadline !== null) form.deadline = deadline
}

function updateUnit(): void {
  const oldUnit = sourceUnit.value
  const newUnit = form.unit
  if (oldUnit === newUnit) return
  planningUpdateInProgress.value = true
  try {
    form.goal = String(convertProjectUnit(numberFrom(form.goal), oldUnit, newUnit))
    const recorded = props.balanceEditable ? undefined : props.recordedTotal?.(newUnit)
    form.total = String(recorded ?? convertProjectUnit(numberFrom(form.total), oldUnit, newUnit))
    form.personalGoal = String(convertProjectUnit(numberFrom(form.personalGoal), oldUnit, newUnit))
    sourceUnit.value = newUnit
  } finally {
    planningUpdateInProgress.value = false
  }
  if (form.deadline) updateDailyGoal()
}

function toggleInfinite(): void {
  if (form.infinite) {
    form.noDeadline = true
    form.personalGoal = '0'
    form.deadline = ''
  } else {
    updatePlanFromGoal()
  }
}

function toggleNoDeadline(): void {
  if (form.noDeadline) {
    form.recalculatePlan = false
    form.deadline = ''
    form.personalGoal = '0'
    return
  }
  form.deadline = minimumDeadline.value
  updateDailyGoal()
}

async function submit(): Promise<void> {
  if (props.serverConflict || props.submitting || paused.value || sync?.busy()) return
  const errors: string[] = []
  const name = form.name.trim()
  const goal = numberFrom(form.goal)
  const total = numberFrom(form.total)
  const personalGoal = numberFrom(form.personalGoal)
  if (!name) errors.push(t('Введите название проекта.'))
  if (!props.project.stages.length && !form.infinite && (!Number.isFinite(goal) || goal <= 0)) {
    errors.push(t('Цель должна быть больше нуля.'))
  }
  if (!props.project.stages.length && (!Number.isFinite(total) || total < 0)) {
    errors.push(t('Текущее значение не может быть отрицательным.'))
  }
  if (!Number.isFinite(personalGoal) || personalGoal < 0) {
    errors.push(t('Цель на день не может быть отрицательной.'))
  }
  validationErrors.value = errors
  if (errors.length) {
    await nextTick()
    errorSummary.value?.focus()
    return
  }

  if (
    props.project.stages_enabled
    && !form.stagesEnabled
    && !window.confirm(t(
      'Все записи этапов будут перенесены в проект в хронологическом порядке. Цели и прогресс этапов сложатся и будут пересчитаны как записи одного проекта. Карты этапов не объединяются с картой проекта и будут удалены.',
    ))
  ) return
  if (
    form.unit !== props.project.unit
    && !window.confirm(t(
      'Изменение типа отслеживаемого значения приведет к необратимой конвертации текущей цели, прогресса и записей в новый тип (с округлением в большую сторону).\nПродолжить?',
    ))
  ) return

  const dailyGoalIncreased = personalGoal > props.project.personal_goal + 0.000001
  if (
    dailyGoalIncreased
    && !window.confirm(t(
      'Вы хотите увеличить цель на день, уменьшить ее не выйдет, пока она не будет выполнена.\nПродолжить?',
    ))
  ) return

  const payload: ProjectUpdate = {}
  if (name !== props.project.name) payload.name = name
  if (form.unit !== props.project.unit) payload.unit = form.unit
  const deadline = form.noDeadline ? null : (form.deadline || null)
  if (deadline !== props.project.deadline?.slice(0, 10) && !(deadline === null && props.project.deadline === null)) {
    payload.deadline = deadline
  }
  if (Math.abs(personalGoal - props.project.personal_goal) >= 0.000001) {
    payload.personal_goal = personalGoal
    if (dailyGoalIncreased) payload.confirm_daily_goal_increase = true
  }
  if (form.stagesEnabled !== props.project.stages_enabled) payload.stages_enabled = form.stagesEnabled
  if (form.coverImage !== props.project.cover_image) payload.cover_image = form.coverImage
  if (form.workMethod !== props.project.work_method) payload.work_method = form.workMethod
  if (form.streakEnabled !== props.project.streak_enabled) payload.streak_enabled = form.streakEnabled
  if (form.autoFreeze !== (props.project.auto_freeze ?? true)) payload.auto_freeze = form.autoFreeze
  if (
    form.stagesEnabled
    && form.combineStageMindmaps !== props.project.combine_stage_mindmaps
  ) payload.combine_stage_mindmaps = form.combineStageMindmaps
  if (!props.project.stages.length) {
    if (form.infinite !== props.project.infinite) payload.infinite = form.infinite
    if (!form.infinite && (props.project.goal === null || Math.abs(goal - props.project.goal) >= 0.000001)) {
      payload.goal = goal
    }
    // A unit change updates the preview even for immutable progress history.
    // In that case the stored symbol facts remain the source of the total.
    if (props.balanceEditable && Math.abs(total - props.project.total) >= 0.000001) payload.total = total
  }
  if (form.recalculatePlan && canRecalculatePlan.value) payload.recalculate_plan = true
  emit('submit', payload)
}

function requestClose(): void {
  if (!props.submitting) emit('close')
}

watch(
  () => props.open,
  (open) => {
    if (open) fill()
  },
  { immediate: true },
)

// A verified cover can arrive after the dialog opens. Only update the
// untouched thumbnail, never reset other fields or undo a removal.
watch(() => props.project.cover_image, image => {
  if (props.open && props.cloudPlan && !coverEdited.value) form.coverImage = image
})

watch(() => form.deadline, (deadline) => {
  if (deadline) form.noDeadline = false
  updateDailyGoal()
}, { flush: 'sync' })
watch(() => form.personalGoal, updateDeadline, { flush: 'sync' })
watch(() => form.goal, updatePlanFromGoal, { flush: 'sync' })
watch(() => form.total, updatePlanFromTotal, { flush: 'sync' })
watch(() => form.recalculatePlan, updateDeadline, { flush: 'sync' })
</script>

<template>
  <IonModal
    :is-open="open"
    css-class="workspace-dialog-modal"
    :backdrop-dismiss="!submitting"
    :keyboard-close="!submitting"
    @did-dismiss="requestClose"
  >
    <IonHeader class="workspace-dialog-header ion-no-border">
      <div>
        <p>{{ t('Параметры проекта') }}</p>
        <h2>{{ t('Редактировать проект') }}</h2>
      </div>
      <button
        class="workspace-dialog-close"
        type="button"
        :aria-label="t('Закрыть')"
        :disabled="submitting"
        @click="requestClose"
      >
        <IonIcon :icon="closeOutline" aria-hidden="true" />
      </button>
    </IonHeader>

    <IonContent class="workspace-dialog-content">
      <form id="project-edit-form" class="workspace-form" novalidate @submit.prevent="submit">
        <div
          v-if="validationErrors.length"
          ref="errorSummary"
          class="workspace-form-error"
          role="alert"
          tabindex="-1"
        >
          <strong>{{ t('Проверьте форму') }}</strong>
          <ul><li v-for="error in validationErrors" :key="error">{{ error }}</li></ul>
        </div>
        <PlanRevisionChoice v-if="serverConflict" @choose="reconcile">
          <slot name="server-version" />
        </PlanRevisionChoice>
        <div v-else-if="apiError" class="workspace-form-error" role="alert">
          <strong>{{ t('Не удалось сохранить проект') }}</strong>
          <p>{{ apiError }}</p>
        </div>

        <ProjectSyncControl v-if="open" class="workspace-field--wide" :key="project.id" :project-id="project.id" :name="project.name" :disabled="submitting" />
        <p v-if="paused" class="workspace-field--wide">{{ t('Синхронизация приостановлена. Проект доступен только для чтения.') }}</p>
        <div :inert="paused" class="project-edit-fields">
        <label class="workspace-field workspace-field--wide" for="edit-project-name">
          <span>{{ t('Название') }}</span>
          <input id="edit-project-name" ref="nameInput" v-model="form.name" maxlength="300" autocomplete="off" />
        </label>
        <ProjectCoverEditor
          v-model="form.coverImage"
          @update:model-value="coverEdited = true"
          workspace-wide
          :disabled="submitting"
        />
        <label class="workspace-field" for="edit-project-unit">
          <span>{{ t('Единица прогресса') }}</span>
          <select id="edit-project-unit" v-model="form.unit" @change="updateUnit">
            <option value="symbols">{{ t('Символы') }}</option>
            <option value="A4">{{ t('Листы A4') }}</option>
            <option value="author_list">{{ t('Авторские листы') }}</option>
            <option value="ficbook_pages">{{ t('Страницы Ficbook') }}</option>
          </select>
        </label>
        <div class="workspace-field">
          <label class="workspace-field__inner" for="edit-project-deadline">
            <span>{{ t('Срок') }}</span>
            <input id="edit-project-deadline" v-model="form.deadline" type="date" :min="minimumDeadline" :disabled="form.infinite || form.noDeadline" @input="updateDailyGoal" @change="updateDailyGoal" />
          </label>
          <label class="workspace-check workspace-check--compact">
            <input v-model="form.noDeadline" name="no_deadline" type="checkbox" :disabled="form.infinite" @change="toggleNoDeadline" />
            <span>{{ t('Нет дедлайна') }}</span>
          </label>
        </div>
        <label v-if="!project.stages.length" class="workspace-field" for="edit-project-goal">
          <span>{{ t('Общая цель') }}</span>
          <input
            id="edit-project-goal"
            v-model="form.goal"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            :disabled="form.infinite"
            @input="updatePlanFromGoal"
            @change="updatePlanFromGoal"
          />
        </label>
        <label v-if="!project.stages.length" class="workspace-field" for="edit-project-total">
          <span>{{ t('Текущее значение') }}</span>
          <input
            id="edit-project-total"
            :disabled="!balanceEditable"
            v-model="form.total"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            @input="updatePlanFromTotal"
            @change="updatePlanFromTotal"
          />
        </label>
        <label class="workspace-field" :class="{ 'workspace-field--wide': project.stages.length }" for="edit-project-personal-goal">
          <span>{{ t('Цель на день') }}</span>
          <input
            id="edit-project-personal-goal"
            v-model="form.personalGoal"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            :disabled="form.infinite || form.noDeadline"
            @input="updateDeadline"
            @change="updateDeadline"
          />
        </label>
        <label class="workspace-field workspace-field--wide" for="edit-project-work-method">
          <span>{{ t('Метод работы с проектом') }}</span>
          <select id="edit-project-work-method" v-model="form.workMethod">
            <option value="manual">{{ t('Ручное добавление записей') }}</option>
            <option v-if="!cloudPlan || project.work_method === 'sync'" :disabled="cloudPlan" value="sync">{{ t('Синхронизация') }}</option>
            <option value="app">{{ t('В приложении') }}</option>
          </select>
          <small>{{ form.workMethod === 'manual' ? t('Записи добавляются вручную. Текст и синхронизация предложат сменить метод.') : form.workMethod === 'sync' ? t('Прогресс обновляется только из подключённого внешнего файла.') : t('Прогресс добавляется только по тексту во встроенном редакторе.') }}</small>
        </label>

        <div class="workspace-options workspace-field--wide">
          <label v-if="!project.stages.length" class="workspace-check">
            <input v-model="form.infinite" type="checkbox" @change="toggleInfinite" />
            <span><strong>{{ t('Проект без конечной цели') }}</strong></span>
          </label>
          <label class="workspace-check">
            <input v-model="form.stagesEnabled" :disabled="cloudPlan && !!project.stages.length" type="checkbox" />
            <span><strong>{{ t('Проект с этапами') }}</strong></span>
          </label>
          <label v-if="globalStreakEnabled" class="workspace-check">
            <input id="edit-project-streak-enabled" v-model="form.streakEnabled" name="streak_enabled" type="checkbox" />
            <span><strong>{{ t('Отслеживать серию') }}</strong></span>
          </label>
          <label
            v-if="globalStreakEnabled && gameModeEnabled && form.streakEnabled"
            class="workspace-check"
          >
            <input id="edit-project-auto-freeze" v-model="form.autoFreeze" name="auto_freeze" type="checkbox" />
            <span><strong>{{ t('Использовать заморозку автоматически') }}</strong></span>
          </label>
          <label v-if="form.stagesEnabled" class="workspace-check">
            <input v-model="form.combineStageMindmaps" type="checkbox" />
            <span>
              <strong>{{ t('Объединять карты этапов') }}</strong>
              <small>{{ t('Показывать карты этапов как единую карту проекта') }}</small>
            </span>
          </label>
          <label v-if="canRecalculatePlan" class="workspace-check">
            <input v-model="form.recalculatePlan" type="checkbox" @change="updateDeadline" />
            <span><strong>{{ t('Пересчитать цели на день с сегодняшнего дня') }}</strong></span>
          </label>
        </div>

        </div>
      </form>
    </IonContent>
    <IonFooter class="workspace-dialog-footer ion-no-border">
      <IonToolbar>
        <div class="workspace-form-actions">
          <button class="nf-button nf-button--secondary" type="button" :disabled="submitting" @click="requestClose">
            {{ t('Отмена') }}
          </button>
          <button class="nf-button" type="submit" form="project-edit-form" :disabled="submitting || serverConflict || paused || sync?.busy()">
            <IonSpinner v-if="submitting" name="crescent" aria-hidden="true" />
            {{ submitting ? t('Сохраняем…') : t('Сохранить') }}
          </button>
        </div>
      </IonToolbar>
    </IonFooter>
  </IonModal>
</template>

<style src="./workspaceDialog.css"></style>

<style scoped>
.project-edit-fields { display: contents; }
.project-edit-fields[inert] > * { opacity: .65; }
</style>
