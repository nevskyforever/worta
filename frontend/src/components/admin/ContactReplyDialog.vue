<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { adminApi, type ContactReply } from '@/api/admin'
import { ApiError } from '@/api/client'
import { useAdminText } from './copy'

const props = defineProps<{ uid: string; uidvalidity: string; reply: ContactReply }>()
const emit = defineEmits<{ close: [result: string, accepted: boolean]; denied: [] }>()
const { t } = useAdminText()
const dialog = ref<HTMLDialogElement>()
const draft = ref('')
const text = computed(() => draft.value.trim())
const preview = ref(false)
const sending = ref(false)
const result = ref('')
const accepted = ref(false)
const controller = new AbortController()

onMounted(() => {
  const node = dialog.value!
  if (node.showModal) node.showModal()
  else node.setAttribute('open', '')
})
onBeforeUnmount(() => {
  controller.abort()
  draft.value = ''
  dialog.value?.close?.()
})

async function send() {
  if (!preview.value || sending.value || result.value || !text.value || text.value.length > 10_000) return
  sending.value = true
  try {
    const response = await adminApi.contactReply(props.uid, props.uidvalidity, text.value,
      props.reply.confirmation, controller.signal)
    if (controller.signal.aborted) return
    const noCopy = response?.code === 'contact_mail_reply_accepted_without_copy'
    accepted.value = response?.code === 'contact_mail_reply_accepted' || noCopy
    result.value = t(noCopy ? 'replyWithoutCopy' : accepted.value ? 'replyAccepted' : 'replyUnknown')
  } catch (reason) {
    if (controller.signal.aborted) return
    if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
      emit('denied')
      return
    }
    if (reason instanceof ApiError && reason.code === 'contact_mail_reply_duplicate') result.value = t('replyDuplicate')
    else if (reason instanceof ApiError && reason.status >= 400 && reason.status < 500) result.value = t('replyFailed')
    else result.value = t('replyUnknown')
  } finally { sending.value = false }
}
</script>

<template>
  <dialog ref="dialog" class="reply-dialog" aria-labelledby="reply-heading" @cancel.prevent="!sending && emit('close', result, accepted)">
    <div class="reply-form">
      <h2 id="reply-heading">{{ t(preview ? 'letter' : 'reply') }}</h2>
      <dl translate="no">
        <dt>{{ t('mailFrom') }}</dt><dd>contact@worta.ru</dd>
        <dt>{{ t('mailTo') }}</dt><dd><bdi>{{ reply.recipient }}</bdi></dd>
        <dt>{{ t('mailSubject') }}</dt><dd><bdi>{{ reply.subject }}</bdi></dd>
      </dl>
      <label v-if="!preview">
        {{ t('replyText') }}
        <textarea v-model="draft" rows="8" maxlength="10000" autofocus autocomplete="off" spellcheck="false" />
      </label>
      <div v-else class="reply-body" dir="auto" translate="no">{{ text + '\n\n' + reply.signature }}</div>
      <p v-if="result" :role="accepted ? 'status' : 'alert'" :class="{ 'ua-error': !accepted }">{{ result }}</p>
      <div class="w-flex reply-actions">
        <button type="button" class="ua-btn" :disabled="sending" @click="emit('close', result, accepted)">{{ t(result ? 'close' : 'cancel') }}</button>
        <template v-if="!result">
          <button v-if="!preview" type="button" class="ua-btn ua-main" :disabled="!text || text.length > 10000"
            @click="preview = true">{{ t('letter') }}</button>
          <template v-else>
            <button type="button" class="ua-btn" :disabled="sending" @click="preview = false">{{ t('editReply') }}</button>
            <button type="button" class="ua-btn ua-main" :disabled="sending" @click="send">{{ t(sending ? 'sending' : 'confirmSend') }}</button>
          </template>
        </template>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.reply-dialog {
  padding: clamp(16px, 3cqw, 28px); background: var(--panel); color: var(--ink);
  border: 1px solid var(--hair); border-radius: 16px; width: min(36rem, 94vw);
  max-height: 92dvh; overflow-y: auto; overscroll-behavior: contain;
}
.reply-dialog::backdrop { background: rgb(14 30 59 / 44%); }
.reply-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; margin: 0; }
dt { color: var(--sub); }
dd { margin: 0; }
label { display: grid; gap: 8px; }
textarea, .reply-body {
  box-sizing: border-box; width: 100%; min-width: 0; background: var(--faint); color: var(--ink); font: inherit;
  padding: 14px; border-radius: 10px; font-size: 16px; line-height: 1.55; white-space: pre-wrap;
}
textarea { resize: vertical; border: 1px solid var(--ua-line); outline-color: var(--blue); }
.reply-actions { flex-wrap: wrap; justify-content: flex-end; }
</style>
