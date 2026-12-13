<script setup lang="ts">
import { computed, ref } from 'vue'
import { IonIcon } from '@ionic/vue'
import { closeCircleOutline, searchOutline } from 'ionicons/icons'
import StatePanel from '@/components/ui/StatePanel.vue'
import { useLocaleStore } from '@/stores/locale'

type Row = { id: string; project_id: string; stage_id: string | null; updated_at: string | null; name: string }
const props = defineProps<{ items: Row[]; cloud?: boolean; loading?: boolean; error?: string | null }>()
defineEmits<{ open: [project: string, document: string]; retry: [] }>()
const locale = useLocaleStore()
const t = locale.translate
const search = ref('')
function timestamp(item: Row) {
  return Date.parse(item.updated_at ?? '') || 0
}
const visibleDocuments = computed(() => {
  const query = search.value.trim().toLocaleLowerCase(locale.localeTag)
  return props.items.filter(item => item.name.toLocaleLowerCase(locale.localeTag).includes(query))
    .sort((left, right) => timestamp(right) - timestamp(left))
})
</script>
<template>
  <main class="texts">
    <p class="eyebrow">{{ t('Документы') }}</p>
    <h1 :id="cloud ? 'browser-cloud-account-title' : undefined">{{ t('Тексты') }}</h1>
    <label class="texts-search" for="texts-search">
      <span class="visually-hidden">{{ t('Поиск по проектам и источникам') }}</span>
      <IonIcon :icon="searchOutline" aria-hidden="true" />
      <input id="texts-search" v-model="search" autocomplete="off" :placeholder="t('Поиск по проектам и источникам')" type="search" />
      <button v-if="search" :aria-label="t('Очистить поиск')" class="clear-search" type="button" @click="search = ''">
        <IonIcon :icon="closeCircleOutline" aria-hidden="true" />
      </button>
    </label>
    <StatePanel v-if="loading" :title="t('Загружаем проекты')" loading />
    <div v-else-if="error" role="alert">{{ error }}
      <button class="nf-button" type="button" @click="$emit('retry')">{{ t('Повторить') }}</button>
    </div>
    <p v-if="!items.length && !loading && !error">{{ t('Здесь появятся тексты проектов и источников после первого открытия редактора.') }}</p>
    <StatePanel v-else-if="items.length && !visibleDocuments.length" :icon="searchOutline" :title="t('Ничего не найдено')">
      <button class="nf-button nf-button--secondary" type="button" @click="search = ''">{{ t('Очистить поиск') }}</button>
    </StatePanel>
    <ul v-else-if="visibleDocuments.length">
      <li v-for="item in visibleDocuments" :key="item.id">
        <button v-if="cloud" class="document-link" type="button" @click="$emit('open', item.project_id, item.id)">
          <strong>{{ item.name }}</strong><span v-if="!item.stage_id"> → {{ t('Текст проекта').toLocaleLowerCase(locale.localeTag) }}</span>
        </button>
        <RouterLink v-else :to="item.stage_id ? { name: 'stage-document', params: { projectId: item.project_id, stageId: item.stage_id }, query: { title: item.name } } : { name: 'document', params: { projectId: item.project_id }, query: { title: item.name } }">
          <strong>{{ item.name }}</strong><span v-if="!item.stage_id"> → {{ t('Текст проекта').toLocaleLowerCase(locale.localeTag) }}</span>
        </RouterLink>
      </li>
    </ul>
  </main>
</template>
<style scoped>.texts{width:min(100%,70rem);margin:0 auto;padding:var(--nf-space-6)}.texts h1{margin-top:0}.eyebrow{color:var(--nf-color-text-muted);font-weight:700;text-transform:uppercase;font-size:.8rem}.texts-search{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:var(--nf-space-2);align-items:center;min-height:3rem;margin:var(--nf-space-5) 0;padding:0 var(--nf-space-3);border:1px solid var(--nf-color-border);border-radius:var(--nf-radius-sm);background:var(--nf-color-surface)}.texts-search:focus-within{border-color:var(--nf-color-focus);box-shadow:0 0 0 2px color-mix(in srgb,var(--nf-color-focus) 25%,transparent)}.texts-search input{width:100%;min-height:2.75rem;border:0;outline:0;background:transparent;color:var(--nf-color-text)}.texts-search input::placeholder{color:var(--nf-color-text-muted)}.clear-search{display:grid;width:2.5rem;height:2.5rem;padding:0;place-items:center;border:0;border-radius:var(--nf-radius-pill);background:transparent;color:var(--nf-color-text-muted);cursor:pointer}.clear-search ion-icon{font-size:1.25rem}.texts ul{display:grid;gap:.6rem;padding:0;list-style:none}.texts button.document-link,.texts a{width:100%;text-align:start;font:inherit;cursor:pointer;display:block;padding:1rem;border:1px solid var(--nf-color-border);border-radius:var(--nf-radius-md);color:var(--nf-color-text);background:var(--nf-color-surface);text-decoration:none}.texts span{color:var(--nf-color-text-muted)}</style>
