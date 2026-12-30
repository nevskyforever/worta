<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { diagnostics as desktopJournal, type Diagnostics, type DiagnosticStats } from '@/diagnostics/service'
import { consentCopy } from '@/diagnostics/consentCopy'
import { consentRevision, reportConsent, reportsAvailable, setReportConsent } from '@/diagnostics/reports'
import { openExternalUrl } from '@/platform/runtime'
import { publicLegalUrl } from '@/components/agreement/publicLegalUrl'
import { useLocaleStore } from '@/stores/locale'
import FriendlyStatus from './FriendlyStatus.vue'
const props = defineProps<{ journal?: Diagnostics }>()
const diagnostics = props.journal ?? desktopJournal
const locale = useLocaleStore()
const t = locale.translate
const copy = computed(() => consentCopy[locale.language])
const review = ref(false)
const reportError = ref<'linkFailed' | 'failed'>()
function choose(grant: boolean) {
  const saved = setReportConsent(grant, locale.language)
  reportError.value = saved ? undefined : 'failed'
  review.value = !saved
}
async function openPrivacy() {
  try { await openExternalUrl(publicLegalUrl) }
  catch { reportError.value = 'linkFailed' }
}
const stats = ref<DiagnosticStats>({ count: 0, bytes: 0, last_event_at: null })
const busy = ref(false), error = ref(false), done = ref('')
async function refresh() { stats.value = await diagnostics.stats(); error.value = stats.value.write_failed === true }
async function action(kind: 'copy' | 'export' | 'clear') {
  if (busy.value) return
  busy.value = true; error.value = false; done.value = ''
  try {
    const result = await diagnostics[kind]()
    if (kind !== 'export' || result !== false) done.value = kind === 'copy' ? 'Журнал скопирован.' : kind === 'export' ? 'Журнал экспортирован.' : 'Журнал очищен.'
    await refresh()
  } catch { error.value = true } finally { busy.value = false }
}
onMounted(() => { void refresh().catch(() => { error.value = true }) })
</script>
<template>
  <section class="settings-card" aria-labelledby="diagnostics-title">
    <h2 id="diagnostics-title">{{ t('Диагностика') }}</h2>
    <p v-if="reportsAvailable">{{ journal ? copy.journalWeb : copy.journalDesktop }}</p>
    <p v-else>{{ journal ? t('Журнал хранится в памяти вкладки до блокировки ключа или выхода. Автоматической отправки нет.') : t('Журнал хранится только на этом компьютере. Тексты, названия, пароли и ключи в него не записываются. Автоматической отправки нет.') }}</p>
    <p>{{ t('Событий') }}: {{ stats.count }} · {{ Math.ceil(stats.bytes / 1024) }} {{ t('КБ') }}</p>
    <p>{{ t('Последнее событие') }}: {{ stats.last_event_at ?? '—' }}</p>
    <p>{{ t('Очистите журнал, повторите проблему и скопируйте или экспортируйте результат для проверки.') }}</p>
    <div class="diagnostic-actions">
      <button type="button" class="nf-button" :disabled="busy" @click="action('copy')">{{ t('Скопировать журнал') }}</button>
      <button type="button" class="nf-button" :disabled="busy" @click="action('export')">{{ t('Экспортировать журнал') }}</button>
      <button type="button" class="nf-button nf-button--secondary" :disabled="busy" @click="action('clear')">{{ t('Очистить журнал') }}</button>
    </div>
    <p v-if="done" role="status">{{ t(done) }}</p>
    <FriendlyStatus v-if="error" code="diagnostic_storage_unavailable" subsystem="application" />
    <section v-if="reportsAvailable" class="reports" aria-labelledby="reports-title">
      <strong id="reports-title">{{ copy.title }}</strong>
      <p role="status">{{ reportConsent ? copy.on : copy.off }}</p>
      <div class="report-actions">
        <button type="button" class="nf-button nf-button--secondary" :aria-expanded="review"
          aria-controls="report-terms" @click="review = !review">{{ copy.review }}</button>
        <button v-if="reportConsent" type="button" class="nf-button" @click="choose(false)">{{ copy.withdraw }}</button>
      </div>
      <div v-show="review" id="report-terms">
        <p>{{ copy.consent }}</p>
        <p>{{ copy.handling }}</p>
        <p><a :href="publicLegalUrl" target="_blank" rel="noopener noreferrer"
          @click.prevent="openPrivacy">{{ copy.privacy }}</a> · {{ consentRevision }}</p>
        <div v-if="!reportConsent" class="report-actions">
          <button type="button" class="nf-button nf-button--secondary" @click="choose(false)">{{ copy.decline }}</button>
          <button type="button" class="nf-button" @click="choose(true)">{{ copy.grant }}</button>
        </div>
      </div>
      <p v-if="reportError" role="alert">{{ copy[reportError] }}</p>
    </section>
  </section>
</template>
<style scoped>
.diagnostic-actions, .report-actions { display: flex; gap: .5rem; flex-wrap: wrap; }
.reports { border-top: 1px solid var(--nf-color-border); margin-top: 1rem; padding-top: 1rem; overflow-wrap: anywhere; }
.reports p { line-height: 1.5; font-size: .9rem; }
.reports a { color: var(--nf-color-primary); }
.report-actions button { min-width: 0; max-width: 100%; height: auto; white-space: normal; }
</style>
