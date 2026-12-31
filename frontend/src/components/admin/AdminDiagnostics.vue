<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { IonIcon } from '@ionic/vue'
import { chevronBackOutline, chevronForwardOutline, cloudUploadOutline, downloadOutline, refreshOutline } from 'ionicons/icons'
import { ApiError } from '@/api/client'
import { adminSession, type AdminAccess } from '@/api/admin'
import { useLocaleStore } from '@/stores/locale'
import { useAdminText } from './copy'
import { downloadReport, fetchSummary, series, statuses, type DiagnosticIssue, type DiagnosticSummary, type StatusChange } from './diagnosticReports'
import DiagnosticStatuses from './DiagnosticStatuses.vue'

const MetricChart = defineAsyncComponent(() => import('./MetricChart.vue'))
const props = defineProps<{ access: AdminAccess }>()
const { t, number } = useAdminText()
const locale = useLocaleStore()
const summary = shallowRef<DiagnosticSummary>()
const charts = computed(() => summary.value && series(summary.value))
const lifetime = adminSession.lifetime()
const controller = new AbortController()
const busy = ref(false)
const error = ref<'denied' | 'reportsUnavailable' | 'reportsDisabled' | 'exportFailed' | 'staleStatuses' | 'statusUnconfirmed'>()
const saved = ref(false)
const statusMode = ref<'import' | 'edit'>()
const period = ref<7 | 30>(30)
const platform = ref('')
const version = ref('')
const first = ref(false)
const status = ref('')
const page = ref(0)
const pageSize = 25
const selected = ref(new Set<string>())
const expanded = ref<string>()
const selection = computed(() => summary.value?.issues.filter(item => selected.value.has(item.id)) ?? [])
const filtered = computed(() => (charts.value?.issues ?? []).filter(({ issue, firstVersion }) =>
  (!platform.value || platform.value === issue.platform)
  && (status.value === 'open' ? issue.status !== 'fixed' : !status.value || status.value === issue.status)
  && (!version.value || (first.value ? firstVersion === version.value : issue.daily.some(d => d.version === version.value)))))
const rows = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
watch([platform, version, status, first], () => {
  page.value = 0
  selected.value.clear()
})
watch(page, () => { expanded.value = undefined })
watch(version, value => { if (!value) first.value = false })

function reset() {
  platform.value = version.value = status.value = ''
  first.value = false
  expanded.value = undefined
  page.value = 0
  selected.value.clear()
}

function clear() {
  statusMode.value = undefined
  summary.value = undefined
  saved.value = false
  reset()
}
function failed(reason: 'denied' | 'staleStatuses' | 'statusUnconfirmed') {
  if (reason === 'staleStatuses') {
    // Refresh stale owner decisions without ever overwriting another review.
    void load(undefined, status.value === 'open', true)
    return
  }
  clear()
  error.value = reason
}
function dispose() {
  controller.abort()
  clear()
}
function allowed() {
  return props.access.is_owner && !lifetime.aborted && !controller.signal.aborted
}
async function load(updates?: StatusChange[], onlyOpen = status.value === 'open', stale = false) {
  if (busy.value) return
  clear()
  if (!allowed()) return failed('denied')
  error.value = undefined
  busy.value = true
  try {
    const data = await fetchSummary(controller.signal)
    if (!allowed()) return failed('denied')
    summary.value = data
    if (onlyOpen) status.value = 'open'
    if (stale) error.value = 'staleStatuses'
    if (updates?.length) {
      const byId = new Map(data.issues.map(issue => [issue.id, issue]))
      saved.value = updates.every(change => {
        const row = byId.get(change.id)
        return row && row.revision === change.revision + 1 && row.status === change.status
          && row.fixed_version === change.fixed_version
      })
      if (!saved.value) error.value = 'statusUnconfirmed'
    }
  } catch (reason) {
    if (controller.signal.aborted) return
    if (reason instanceof ApiError && [401, 403].includes(reason.status)) return failed('denied')
    error.value = updates ? 'statusUnconfirmed' : reason instanceof ApiError && reason.code === 'diagnostics_disabled' ? 'reportsDisabled' : 'reportsUnavailable'
  } finally { busy.value = false }
}
function download(issues: DiagnosticIssue[], template = false) {
  if (!allowed()) return failed('denied')
  if (!summary.value || !issues.length) return
  error.value = undefined
  try { downloadReport(summary.value, issues, template) } catch { error.value = 'exportFailed' }
}
function day(iso: string) {
  return new Date(iso).toLocaleDateString(locale.localeTag, { day: 'numeric', month: 'short', timeZone: 'UTC' })
}
function name(value: string) {
  return ({ web: 'Web', windows: 'Windows', 'macos-arm64': 'macOS Apple Silicon', 'macos-x64': 'macOS Intel' } as Record<string, string>)[value]
}
onMounted(() => {
  lifetime.addEventListener('abort', dispose, { once: true, signal: controller.signal })
  void load()
})
watch(() => props.access.is_owner, owner => { if (!owner) failed('denied') })
onBeforeUnmount(dispose)
</script>

<template>
  <div class="w-wrap ua-body diagnostics">
    <div class="w-between ua-lead">
      <h1>{{ t('reports') }}</h1>
      <button class="ua-btn" type="button" :disabled="busy" @click="load(undefined, true)">{{ t('reviewOpen') }}</button>
      <button class="ua-btn" type="button" :disabled="busy" @click="load()">
        <IonIcon :icon="refreshOutline" aria-hidden="true" />{{ t('refreshMail') }}
      </button>
    </div>
    <p v-if="busy" role="status">{{ t('loading') }}</p>
    <p v-if="error" role="alert" class="ua-error">{{ t(error) }}</p>
    <p v-if="saved" role="status" class="success">{{ t('saved') }}</p>
    <template v-if="summary && charts">
      <p class="subtitle">{{ summary.from }} – {{ summary.to }} · UTC · {{ t('reportsHint') }}</p>
      <p v-if="!summary.issues.length" class="ua-empty">{{ t('noReports') }}</p>
      <template v-else>
        <section class="summary">
          <article class="card">
            <div class="kpis">
              <span>{{ t('todayUTC') }}<b>{{ number(charts.reports(1)) }}</b></span>
              <span>{{ t('weekUTC') }}<b>{{ number(charts.reports(7)) }}</b></span>
              <span>{{ t('monthUTC') }}<b>{{ number(charts.reports(30)) }}</b></span>
            </div>
            <div class="w-between">
              <h2>{{ t('dailyReports') }}</h2>
              <div class="w-flex">
                <button v-for="n in ([7, 30] as const)" :key="n" type="button" class="period"
                  :aria-pressed="period === n" @click="period = n">{{ t(n === 7 ? 'weekUTC' : 'monthUTC') }}</button>
              </div>
            </div>
            <MetricChart :title="t('dailyReports')" :labels="charts.days.slice(-period).map(day)" bar
              :series="[{ name: t('reports'), color: 'blue', values: charts.daily.slice(-period) }]" />
          </article>
          <article class="card breakdown">
            <h2>{{ t('platforms') }}</h2>
            <div v-for="[platformId, count] in charts.platforms" :key="platformId" class="w-between">
              <span>{{ name(platformId) }}</span><b>{{ number(count) }}</b>
            </div>
            <h2>{{ t('versions') }}</h2>
            <div class="versions">
              <div v-for="[build, count] in charts.versions" :key="build" class="w-between">
                <span>{{ build }}</span><b>{{ number(count) }}</b>
              </div>
            </div>
          </article>
        </section>

        <section class="card groups">
          <div class="w-between">
            <h2>{{ t('groups') }} · {{ number(filtered.length) }}</h2>
            <div class="w-flex">
              <button type="button" class="ua-btn" @click="download(summary.issues)">
                <IonIcon :icon="downloadOutline" aria-hidden="true" />{{ t('exportAll') }}
              </button>
              <button type="button" class="ua-btn" @click="statusMode = 'import'">
                <IonIcon :icon="cloudUploadOutline" aria-hidden="true" />{{ t('importStatuses') }}
              </button>
            </div>
          </div>
          <div class="w-flex filters">
            <select v-model="platform" :aria-label="t('platforms')">
              <option value="">{{ t('everyPlatform') }}</option>
              <option v-for="[key] in charts.platforms" :key="key" :value="key">{{ name(key) }}</option>
            </select>
            <select v-model="version" :aria-label="t('versions')">
              <option value="">{{ t('everyVersion') }}</option>
              <option v-for="[key] in charts.versions" :key="key" :value="key">{{ key }}</option>
            </select>
            <select v-model="status" :aria-label="t('status')">
              <option value="">{{ t('allStatuses') }}</option>
              <option value="open">{{ t('allOpen') }}</option>
              <option v-for="key in statuses" :key="key" :value="key">{{ t(key) }}</option>
            </select>
            <button type="button" class="ua-btn" :disabled="!version && !platform && !status" @click="reset">{{ t('reset') }}</button>
          </div>
          <label v-if="version" class="w-flex"><input v-model="first" type="checkbox" />{{ t('sinceVersion') }}</label>
          <div class="w-flex actions">
            <label class="w-flex">
              <input type="checkbox" :checked="!!filtered.length && selected.size === filtered.length"
                :indeterminate="selected.size > 0 && selected.size < filtered.length" :disabled="!filtered.length"
                @change="selected = selected.size === filtered.length ? new Set() : new Set(filtered.map(row => row.issue.id))" />
              {{ t('allMatches') }}
            </label>
            <b>{{ t('selected') }} · {{ number(selected.size) }}</b>
            <button type="button" class="ua-btn" :disabled="!selected.size" @click="download(selection)">
              {{ t('exportSelection') }}
            </button>
            <button type="button" class="ua-btn" @click="download(selected.size ? selection : summary.issues, true)">
              {{ t(selected.size ? 'selectedTemplate' : 'allTemplate') }}
            </button>
            <button type="button" class="ua-btn ua-main" :disabled="!selected.size" @click="statusMode = 'edit'">{{ t('editStatuses') }}</button>
          </div>
          <p class="subtitle">{{ t('exportHint') }}</p>
          <p v-if="!rows.length" class="ua-empty">{{ t('noGroups') }}</p>
          <article v-for="{ issue, count, lastDate } in rows" :key="issue.id" class="group">
            <div class="group-header">
              <label class="w-flex">
                <input v-model="selected" type="checkbox" :value="issue.id" />
                <span>
                  <strong>{{ issue.error }}</strong> · {{ name(issue.platform) }}
                  <small>{{ issue.subsystem }} / {{ issue.operation }} / {{ issue.location }}</small>
                </span>
              </label>
              <span :class="['state', issue.status]">{{ t(issue.status) }} {{ issue.fixed_version }}</span>
              <span><b>{{ number(count) }}</b><small>{{ t('lastReport') }} · {{ day(lastDate) }}</small></span>
              <button type="button" class="ua-btn" @click="download([issue])">{{ t('exportOne') }}</button>
            </div>
            <div class="details">
              <button type="button" class="details-link" :aria-expanded="expanded === issue.id"
                @click="expanded = expanded === issue.id ? undefined : issue.id">{{ t('groupDetails') }}</button>
              <p v-if="expanded === issue.id" translate="no">ID {{ issue.id }} · r{{ issue.revision }}</p>
              <div v-if="expanded === issue.id" class="history">
                <div v-for="entry in issue.daily" :key="entry.date + entry.version">
                  <time>{{ entry.date }}</time><span>{{ entry.version }}</span><b>{{ number(entry.count) }}</b>
                </div>
              </div>
            </div>
          </article>
          <div v-if="filtered.length > pageSize" class="w-flex pager">
            <button type="button" class="ua-btn" :aria-label="t('prev')" :disabled="page === 0" @click="page--">
              <IonIcon :icon="chevronBackOutline" aria-hidden="true" />
            </button>
            <span>{{ number(page + 1) }} / {{ number(Math.ceil(filtered.length / pageSize)) }}</span>
            <button type="button" class="ua-btn" :aria-label="t('next')" :disabled="(page + 1) * pageSize >= filtered.length" @click="page++">
              <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
            </button>
          </div>
        </section>
        <DiagnosticStatuses v-if="statusMode" :mode="statusMode" :issues="statusMode === 'edit' ? selection : summary.issues"
          @close="statusMode = undefined" @verify="load($event)" @failed="failed" />
      </template>
    </template>
  </div>
</template>

<style scoped>
.diagnostics { overflow-wrap: anywhere; }
.w-between, .w-flex { flex-wrap: wrap; }
.subtitle, small { color: var(--sub); font-size: 13px; }
small { display: block; margin-top: 4px; }
.summary { display: grid; grid-template-columns: minmax(0, 2fr) minmax(230px, 1fr); gap: 16px; }
.card { border: 1px solid var(--hair); border-radius: 16px; padding: clamp(14px, 2cqw, 22px); background: var(--panel); min-width: 0; }
.kpis { display: grid; grid-template-columns: repeat(3, 1fr); margin-bottom: 20px; font-size: 13px; color: var(--sub); gap: 8px; }
.kpis b { display: block; color: var(--ink); font-size: clamp(20px, 2.5cqw, 28px); }
.period { padding: 6px 10px; font-size: 13px; }
.period[aria-pressed=true], .state { background: var(--ua-wash); color: var(--ua-key); }
.breakdown .w-between { border-bottom: 1px solid var(--hair); padding: 9px 0; }
.breakdown h2:not(:first-child) { margin-top: 18px; }
.versions, .history { max-height: 155px; overflow-y: auto; }
.groups { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.filters select { flex: 1 1 150px; }
.actions { background: var(--faint); border-radius: 10px; padding: 12px; }
.diagnostics input[type=checkbox] { width: 17px; min-height: 0; height: 17px; margin: 0; padding: 0; flex-shrink: 0; accent-color: var(--ua-fill); }
.group { padding-top: 14px; border-top: 1px solid var(--hair); }
.group-header { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) 15% 18% 18%; gap: 12px; }
.group label { flex-wrap: nowrap; min-width: 0; }
.state { padding: 5px 9px; font-size: 13px; border-radius: 8px; justify-self: start; }
.state.fixed, .success { color: var(--good); }
.state.in_progress { color: var(--amber); }
.state.reopened { color: var(--red); }
.details { margin: 8px 0 0 27px; color: var(--sub); font-size: 13px; }
.details-link { color: var(--ua-key); }
.details p { margin: 10px 0; }
.history > div { max-width: 30rem; display: grid; grid-template-columns: 2fr 2fr 1fr; gap: 10px; padding: 4px 0; }
.pager { justify-content: center; }
@container (max-width: 780px) {
  .summary { grid-template-columns: minmax(0, 1fr); }
  .group-header { grid-template-columns: 1fr 1fr; }
  .group-header label { grid-column: 1 / -1; }
  .group-header button { grid-column: 1 / -1; justify-self: start; }
}
</style>
