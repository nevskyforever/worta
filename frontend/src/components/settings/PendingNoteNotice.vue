<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { noteHtmlText, safeNoteTemplate } from '@/components/notes/noteHtml'
import { useLocaleStore } from '@/stores/locale'
import type { PendingNote } from '@/platform/web/pendingNote'

const props = defineProps<{ pending: PendingNote; busy: boolean; canRetry: boolean; retryOnly?: boolean }>()
const emit = defineEmits<{ resolve: [action: 'retry' | 'abandon'] }>()
const locale = useLocaleStore()
const copy = {
  ru: ['Сохранение заметки не подтверждено', 'Повторить сохранение', 'Оставить версию с сервера',
    'Версия на сервере изменилась. Скопируйте нужные правки перед объединением.', 'Удалить неподтверждённую правку из этого браузера?', 'Удалить правку', 'Не подтверждено удаление заметки'],
  en: ['Note save unconfirmed', 'Retry save', 'Keep server version',
    'The server version changed. Copy your edits before merging.', 'Remove this unconfirmed edit from this browser?', 'Remove edit', 'Note deletion unconfirmed'],
  es: ['Guardado de la nota sin confirmar', 'Reintentar guardado', 'Conservar la versión del servidor',
    'La versión del servidor cambió. Copia los cambios antes de combinarlos.', '¿Eliminar este cambio sin confirmar de este navegador?', 'Eliminar cambio', 'Eliminación de la nota sin confirmar'],
  de: ['Speichern der Notiz nicht bestätigt', 'Erneut speichern', 'Serverversion behalten',
    'Die Serverversion hat sich geändert. Kopiere deine Änderungen vor dem Zusammenführen.', 'Diese unbestätigte Änderung aus diesem Browser entfernen?', 'Änderung entfernen', 'Löschen der Notiz nicht bestätigt'],
  fr: ['Enregistrement de la note non confirmé', 'Réessayer l’enregistrement', 'Garder la version du serveur',
    'La version sur le serveur a changé. Copiez vos modifications avant de les fusionner.', 'Supprimer cette modification non confirmée de ce navigateur ?', 'Supprimer la modification', 'Suppression de la note non confirmée'],
  pt_BR: ['Salvamento da nota não confirmado', 'Tentar salvar novamente', 'Manter versão do servidor',
    'A versão no servidor mudou. Copie suas alterações antes de mesclar.', 'Remover esta alteração não confirmada deste navegador?', 'Remover alteração', 'Exclusão da nota não confirmada'],
} as const
const labels = computed(() => copy[locale.language])
const confirm = ref(false)
const edit = computed(() => props.pending.edit)
watch([() => edit.value.eventId, () => props.retryOnly], () => { confirm.value = false })
const text = computed(() => props.pending.html ? noteHtmlText(safeNoteTemplate(edit.value.content).content) : edit.value.content)
</script>

<template>
  <section class="pending-note" data-testid="pending-note" :aria-busy="busy">
    <details open>
      <summary>{{ edit.remove ? labels[6] : labels[0] }}</summary>
      <div class="pending-note__preview">
        <strong v-if="edit.title">{{ edit.title }}</strong>
        <div v-if="text">{{ text }}</div>
        <div v-for="item in edit.checklist" :key="item.id">{{ item.checked ? '☑' : '☐' }} {{ item.text }}</div>
        <div v-if="edit.tags.length">{{ edit.tags.join(', ') }}</div>
      </div>
    </details>
    <p v-if="!pending.unchanged">{{ labels[3] }}</p>
    <p v-if="confirm && !retryOnly" role="alert">{{ labels[4] }}</p>
    <div class="pending-note__actions">
      <template v-if="confirm && !retryOnly">
        <button type="button" class="nf-button nf-button--secondary" :disabled="busy" @click="confirm = false">{{ locale.translate('Отмена') }}</button>
        <button type="button" class="nf-button nf-button--danger" :disabled="busy" @click="emit('resolve', 'abandon')">{{ labels[5] }}</button>
      </template>
      <template v-else>
        <button v-if="pending.unchanged" data-testid="retry-note" type="button" class="nf-button" :disabled="busy || !canRetry"
          @click="emit('resolve', 'retry')">{{ labels[1] }}</button>
        <button v-if="!retryOnly" type="button" class="nf-button nf-button--secondary" :disabled="busy" @click="confirm = true">{{ labels[2] }}</button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.pending-note { min-width: 0; margin-block: 8px; padding: 12px; border: 1px solid var(--nf-color-border); border-radius: 12px; overflow-wrap: anywhere; }
.pending-note summary { cursor: pointer; font-weight: 600; }
.pending-note__preview { margin-block: 8px; max-height: min(24vh, 12rem); overflow: auto; white-space: pre-wrap; user-select: text; }
.pending-note__actions { display: flex; flex-wrap: wrap; gap: 8px; }
.pending-note__actions button { white-space: normal; max-width: 100%; height: auto; }
</style>
