<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { IonContent, IonPage, onIonViewWillEnter } from '@ionic/vue'
import TextsList from '@/components/documents/TextsList.vue'
import { documentsApi } from '@/api/documents'
import { projectsApi } from '@/api/projects'
import { onDataChange } from '@/services/dataChanges'
import { useLocaleStore } from '@/stores/locale'
import type { Project } from '@/types/api'
import type { ProjectDocument } from '@/types/documents'

const documents = ref<ProjectDocument[]>([]); const projects = ref<Project[]>([])
const locale = useLocaleStore()
const t = locale.translate
let loadSequence = 0
let stopDataChanges: (() => void) | undefined
function projectFor(document: ProjectDocument): Project | undefined { return projects.value.find((item) => item.id === document.project_id) }
function ownerFor(document: ProjectDocument): Project | undefined {
  const project = projectFor(document)
  if (!project) return undefined
  return document.stage_id
    ? project.stages.find((stage) => stage.id === document.stage_id)
    : project
}
function isAppDocument(document: ProjectDocument): boolean {
  return ownerFor(document)?.work_method === 'app'
}
function stageNameFor(document: ProjectDocument): string {
  const project = projectFor(document)
  return document.stage_id
    ? project?.stages.find((stage) => stage.id === document.stage_id)?.name ?? t(project?.name === 'Общий проект' ? 'Удалённый источник' : 'Удалённый этап')
    : ''
}
function nameFor(document: ProjectDocument): string {
  const project = projectFor(document)
  if (!project) return t('Удалённый проект')
  return document.stage_id ? `${project.name}: ${stageNameFor(document)}` : project.name
}
const items = computed(() => documents.value.filter(isAppDocument).map(document => ({
  id: document.document_id ?? `${document.project_id}:${document.stage_id}`, project_id: document.project_id, stage_id: document.stage_id,
  updated_at: document.updated_at, name: nameFor(document),
})))
async function loadDocuments(): Promise<void> {
  const sequence = ++loadSequence
  const [loadedDocuments, loadedProjects] = await Promise.all([
    documentsApi.list(),
    projectsApi.list({}),
  ])
  if (sequence !== loadSequence) return
  documents.value = loadedDocuments
  projects.value = loadedProjects
}
onMounted(() => {
  void loadDocuments()
  stopDataChanges = onDataChange((scope) => {
    if (scope === 'projects') void loadDocuments()
  })
})
onIonViewWillEnter(() => { void loadDocuments() })
onBeforeUnmount(() => {
  loadSequence += 1
  stopDataChanges?.()
})
</script>
<template>
  <IonPage><IonContent :fullscreen="true"><TextsList :items="items" /></IonContent></IonPage>
</template>
