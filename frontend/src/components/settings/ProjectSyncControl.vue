<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { currentPlatform } from '@/platform/runtime'
import { desktopCloudEnabled } from '@/platform/desktopCloud'
import { useCloudSessionStore } from '@/stores/cloudSession'
import { useLocaleStore } from '@/stores/locale'
import { webProjectSyncKey } from './projectSync'

const props = defineProps<{ projectId: string; name: string; checkbox?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ import: [id: string] }>()
const t = useLocaleStore().translate
const web = inject(webProjectSyncKey, null)
const desktop = !web && currentPlatform() === 'tauri' && desktopCloudEnabled() ? useCloudSessionStore() : null
const project = computed(() => desktop?.projects.find(p => p.projectId === props.projectId))
const visible = computed(() => web || desktop?.projectBootstrapEnabled)
const checked = computed(() => web ? web.enabled(props.projectId) : project.value?.status === 'initial_sync_completed')
const full = computed(() => project.value?.status === 'local_only' && desktop?.projectCapacity
  && desktop.projectCapacity.used >= desktop.projectCapacity.limit)
const failed = ref(false)
const pending = ref(false)
if (!props.checkbox && desktop?.projectBootstrapEnabled && desktop.authenticated && !desktop.busy
    && !project.value && ['ready', 'completed', 'blocked', 'remaining_work'].includes(desktop.status)) {
  void desktop.refreshProjects().catch(() => { failed.value = true })
}
const confirmId = ref('')
const blocked = computed(() => {
  if (pending.value || props.disabled || confirmId.value) return true
  if (web) return web.busy() || checked.value === undefined
  const p = project.value
  return !p || desktop?.busy || desktop?.syncingAll || desktop?.registryRequests || desktop?.status === 'syncing' || full.value || !(['paused','initial_sync_completed'].includes(p.status)
    || (p.connectionAvailable && (p.status === 'local_only' || (props.checkbox && p.status === 'import_available'))))
})
watch([() => props.projectId, () => project.value?.status], () => {
  confirmId.value = ''
  failed.value = false
})

async function change(confirm = false) {
  const id = props.projectId
  if (pending.value || (confirm ? confirmId.value !== id || desktop?.busy || full.value || desktop?.registryRequests || !project.value?.connectionAvailable : blocked.value)) return
  pending.value = true
  failed.value = false
  try {
    if (web) await web.setEnabled(id, !checked.value)
    else if (desktop) {
      const account = desktop.username
      const connecting = project.value?.status === 'paused' || (project.value?.status === 'local_only' && confirm)
      switch (project.value?.status) {
        case 'import_available': emit('import', id); break
        case 'initial_sync_completed': await desktop.pauseProject(id); break
        case 'paused': await desktop.resumeProject(id); break
        case 'local_only':
          if (confirm) {
            confirmId.value = ''
            await desktop.bootstrapProject(id)
          } else if (await desktop.prepareProjectConnection(id) && props.projectId === id) confirmId.value = id
          break
      }
      // Registration only bootstraps notes. Capture the other owners after
      // explicit consent, and include edits made while a project was paused.
      if (connecting && account === desktop.username && desktop.canRunCycle
        && desktop.projects.some(p => p.projectId === id && p.status === 'initial_sync_completed'))
        await desktop.syncAll()
    }
  } catch {
    if (props.projectId === id) failed.value = true
  } finally { pending.value = false }
}
</script>

<template>
  <div v-if="visible" class="sync-control">
    <label :class="checkbox ? 'choice' : 'workspace-check'">
      <input type="checkbox" :role="checkbox ? undefined : 'switch'" :checked="checked" :disabled="!!blocked"
        :aria-label="checkbox ? name : t('Синхронизация с облаком')" data-testid="project-sync-toggle"
        @click.prevent="change()" />
      <slot v-if="checkbox" />
      <span v-else>{{ t('Синхронизация с облаком') }}
        <small>{{ t('Изменение применяется сразу. Пауза не удаляет данные.') }}</small>
      </span>
    </label>
    <p v-if="full">{{ t('Свободных мест для синхронизации нет.') }}</p>
    <p v-if="!checkbox && desktop && !project">{{ t('Проверьте подключение в настройках облака.') }}</p>
    <p v-if="!checkbox && (checked || project?.status === 'paused' || web)">{{ t('Пауза действует только на выбранный проект. Остальные подключённые проекты продолжают синхронизироваться.') }}</p>
    <p v-if="!checkbox && project?.reason">{{ t(project.reason) }}</p>
    <div v-if="confirmId" class="connect">
      <p>{{ t('После подключения worta отправит в облако данные проекта, включая тексты, заметки и прогресс. Остальные локальные проекты останутся на компьютере.') }}</p>
      <button type="button" class="nf-button" :disabled="pending || desktop?.busy || !!desktop?.registryRequests || !!full" @click="change(true)">{{ t('Подтвердить первоначальное подключение') }}</button>
      <button type="button" class="nf-button nf-button--secondary" @click="confirmId = ''">{{ t('Отмена') }}</button>
    </div>
    <p v-if="failed" role="alert">{{ t('Не удалось изменить синхронизацию. Проверьте подключение и повторите попытку.') }}</p>
  </div>
</template>

<style scoped>
.workspace-check { grid-template-columns: auto minmax(0, 1fr); align-items: center; }
.workspace-check input[role=switch] {
  appearance: none; width: 2.75rem; height: 1.5rem; border-radius: 1rem; padding: .2rem;
  background: var(--nf-color-text-muted); margin: 0; cursor: pointer;
}
input[role=switch]::before { content: ''; display: block; width: 1.1rem; height: 1.1rem; background: white; border-radius: 50%; }
.workspace-check input[role=switch]:checked { background: var(--nf-color-primary); }
input[role=switch]:checked::before { transform: translateX(1.25rem); }
input[role=switch]:disabled { opacity: .6; cursor: default; }
.choice { display:flex; align-items:center; gap:var(--nf-space-3); min-height:44px; cursor:pointer; }
.choice input { width:20px; height:20px; flex:none; accent-color:var(--nf-color-primary); }
.connect { display:flex; flex-wrap:wrap; gap:var(--nf-space-2); }
.connect button { white-space: normal; }
p, small { color:var(--nf-color-text-muted); font-size:.875rem; display:block; font-weight:400; }
[role=alert] { color:var(--nf-color-danger); }
</style>
