<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { IonIcon } from '@ionic/vue'
import { arrowUndoOutline, chevronBackOutline, chevronForwardOutline, fileTrayOutline, mailOpenOutline,
  refreshOutline, shieldOutline, trashOutline } from 'ionicons/icons'
import { adminApi, adminSession, type AdminAccess, type ContactAction, type ContactFolder,
  type ContactInbox, type ContactMessage, type ContactState } from '@/api/admin'
import { ApiError } from '@/api/client'
import ContactReplyDialog from './ContactReplyDialog.vue'
import { useAdminText } from './copy'

const props = defineProps<{ access: AdminAccess }>()
const { t, date, number } = useAdminText()
const lifetime = adminSession.lifetime()
const folders = [
  { id: 'inbox', icon: fileTrayOutline }, { id: 'read', icon: mailOpenOutline },
  { id: 'answered', icon: arrowUndoOutline }, { id: 'spam', icon: shieldOutline }, { id: 'trash', icon: trashOutline },
] as const
const folder = ref<ContactFolder>('inbox')
const limit = 20
const offset = ref(0)
const page = shallowRef<ContactInbox>()
const selected = ref('')
const message = shallowRef<ContactMessage>()
const loading = ref(false)
const changing = ref(false)
const error = ref('')
const replying = ref(false)
const outcome = ref('')
let pending: AbortController | undefined

function closeMessage() {
  pending?.abort()
  pending = undefined
  selected.value = ''
  message.value = undefined
  outcome.value = ''
  replying.value = false
  error.value = ''
  loading.value = false
  changing.value = false
}
function clear() {
  closeMessage()
  page.value = undefined
}
function denied() {
  clear()
  error.value = t('denied')
}
function failed(reason: unknown, fallback: 'mailUnavailable' | 'markFailed' | 'moveFailed' = 'mailUnavailable') {
  if (reason instanceof ApiError) {
    if (reason.status === 401 || reason.status === 403) return denied()
    if (reason.code === 'contact_mail_unconfigured') { error.value = t('mailSetup'); return }
    if (reason.code === 'contact_mail_too_large') { error.value = t('mailLarge'); return }
    if (reason.code === 'contact_mail_changed' || reason.code === 'contact_mail_not_found') {
      clear()
      error.value = t('mailChanged')
      return
    }
  }
  error.value = t(fallback)
}
function canRead() {
  return props.access.is_owner === true && !lifetime.aborted && !replying.value
}
async function load(start = 0, target = folder.value): Promise<void> {
  if (!canRead()) return
  clear()
  folder.value = target
  const request = pending = new AbortController()
  loading.value = true
  try {
    const data = await adminApi.contactInbox(target, start, limit, request.signal)
    if (request.signal.aborted) return
    if (!data.uidvalidity || !Array.isArray(data.messages) || !Number.isSafeInteger(data.total) || data.total < 0
      || data.messages.length > limit || data.messages.some(item => !/^[1-9]\d*$/.test(item.uid))) throw Error()
    if (!data.messages.length && start && data.total) return load()
    if (!data.messages.length && data.total > 0) { error.value = t('mailChanged'); return }
    offset.value = start
    page.value = data
  } catch (reason) {
    if (!request.signal.aborted) failed(reason)
  } finally {
    if (pending === request) loading.value = false
  }
}

// Keep message bodies and reply confirmations out of the list.
function updateHeader(uid: string, { read, answered, folder, can_manage }: ContactState) {
  if (!page.value) return
  page.value = { ...page.value, messages: page.value.messages.map(item => item.uid === uid
    ? { ...item, read, answered, folder, can_manage } : item) }
}
async function change(action: ContactAction) {
  const item = message.value
  if (!canRead() || changing.value || !item?.can_manage || !page.value) return
  const request = pending = new AbortController()
  changing.value = true
  error.value = ''
  try {
    const state = await adminApi.contactState(item.uid, page.value.uidvalidity, action, request.signal)
    if (request.signal.aborted) return
    const expected = action === 'read' ? item.folder : action === 'restore' ? 'inbox' : action
    if (state.folder !== expected || (action === 'read' && !state.read)) throw Error()
    if (action !== 'read') {
      await load(offset.value)
      return
    }
    message.value = { ...item, ...state }
    updateHeader(item.uid, state)
  } catch (reason) {
    if (!request.signal.aborted) failed(reason, action === 'read' ? 'markFailed' : 'moveFailed')
  } finally {
    if (pending === request) changing.value = false
  }
}
async function select(uid: string, refresh = false) {
  if (!canRead() || !page.value || changing.value) return
  if (!refresh) {
    const closing = selected.value === uid
    closeMessage()
    if (closing) return
    selected.value = uid
  }
  const request = pending = new AbortController()
  loading.value = true
  try {
    const data = await adminApi.contactMessage(uid, page.value.uidvalidity, request.signal)
    if (request.signal.aborted) return
    if (data.uid !== uid || typeof data.text !== 'string' || !Array.isArray(data.replies)
      || data.replies.some(item => typeof item.text !== 'string' || typeof item.date !== 'string')
      || (data.reply && !(data.reply.recipient && data.reply.subject && data.reply.signature && data.reply.confirmation))) {
      throw Error()
    }
    message.value = data
    updateHeader(uid, data)
    loading.value = false
    if (!refresh && !data.read && data.can_manage) await change('read')
  } catch (reason) {
    if (!request.signal.aborted) failed(reason)
  } finally {
    if (pending === request) loading.value = false
  }
}
function closeReply(result: string, accepted: boolean) {
  replying.value = false
  outcome.value = result
  if (result && message.value) message.value = { ...message.value, reply: null }
  if (accepted) void select(selected.value, true)
}

onMounted(() => {
  lifetime.addEventListener('abort', denied)
  window.addEventListener('pagehide', clear)
  void load()
})
onBeforeUnmount(() => {
  lifetime.removeEventListener('abort', denied)
  window.removeEventListener('pagehide', clear)
  clear()
})
</script>

<template>
  <div v-if="access.is_owner" class="w-wrap ua-body">
    <div class="ua-lead w-between">
      <div>
        <h1>contact@worta.ru</h1>
        <p class="ua-sub">{{ t('mailPlain') }}</p>
      </div>
      <button type="button" class="ua-btn" :disabled="loading || changing || lifetime.aborted" @click="load()">
        <IonIcon :icon="refreshOutline" aria-hidden="true" />{{ t('refreshMail') }}
      </button>
    </div>
    <nav class="mail-folders" :aria-label="t('folders')">
      <button v-for="item in folders" :key="item.id" class="ua-btn" type="button"
        :aria-current="folder === item.id ? 'page' : undefined" :disabled="changing || lifetime.aborted"
        @click="load(0, item.id)">
        <IonIcon :icon="item.icon" aria-hidden="true" />{{ t(item.id) }}
      </button>
    </nav>
    <div v-if="folder === 'spam'" class="ua-sub">{{ t('spamFilter') }}</div>
    <section class="w-surface ua-list" :aria-label="t(folder)">
      <p v-if="error && !selected" role="alert" class="ua-empty ua-error">{{ error }}</p>
      <p v-else-if="loading && !selected" role="status" class="ua-empty">{{ t('loading') }}</p>
      <p v-else-if="page?.total === 0" role="status" class="ua-empty">{{ t(folder === 'inbox' ? 'emptyInbox' : 'emptyFolder') }}</p>
      <template v-else-if="page">
        <div v-for="item in page.messages" :key="item.uid" class="inbox-row">
          <button type="button" class="mail-header" :aria-expanded="selected === item.uid" :disabled="changing" @click="select(item.uid)">
            <strong>
              <span v-if="!item.read" class="mail-unread" role="img" :aria-label="t('unread')" :title="t('unread')" />
              <IonIcon v-if="item.answered" :icon="arrowUndoOutline" :aria-label="t('answered')" :title="t('answered')" />
              <bdi translate="no">{{ item.sender || t('unknownSender') }}</bdi>
            </strong>
            <bdi translate="no">{{ item.subject || t('noSubject') }}</bdi>
            <time v-if="item.date">{{ date(item.date, true) }}</time>
            <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
          </button>
          <template v-if="selected === item.uid">
            <p v-if="loading" role="status" class="ua-pad">{{ t('loading') }}</p>
            <p v-if="error" role="alert" class="ua-pad ua-error">{{ error }}</p>
            <article v-if="message" class="ua-pad">
              <div class="mail-text" dir="auto" translate="no">{{ message.text || t('noBody') }}</div>
              <p v-if="message.truncated" class="ua-sub">{{ t('mailTruncated') }}</p>
              <section v-for="(answer, i) of message.replies" :key="i" class="mail-answer">
                <h2>{{ t('ourReply') }} <time v-if="answer.date" class="ua-sub">{{ date(answer.date, true) }}</time></h2>
                <div class="mail-text" dir="auto" translate="no">{{ answer.text }}</div>
              </section>
              <p v-if="message.copy_missing" class="ua-sub">{{ t('copyMissing') }}</p>
              <p v-if="outcome" class="ua-sub" role="status">{{ outcome }}</p>
              <p v-else-if="!message.reply && message.folder === 'inbox'" class="ua-sub">{{ t('noReply') }}</p>
              <p v-if="!message.can_manage" class="ua-sub">{{ t('mailReadOnly') }}</p>
              <div class="w-flex mail-actions">
                <button v-if="message.reply && message.folder === 'inbox'" type="button" class="ua-btn ua-main" :disabled="changing || loading" @click="replying = true">
                  <IonIcon :icon="arrowUndoOutline" aria-hidden="true" />{{ t('reply') }}
                </button>
                <template v-if="message.can_manage">
                  <button v-if="message.folder === 'inbox'" type="button" class="ua-btn" :disabled="changing || loading" @click="change('spam')">{{ t('toSpam') }}</button>
                  <button v-else type="button" class="ua-btn" :disabled="changing || loading" @click="change('restore')">{{ t('toInbox') }}</button>
                  <button v-if="message.folder !== 'trash'" type="button" class="ua-btn" :disabled="changing || loading" @click="change('trash')">{{ t('toTrash') }}</button>
                </template>
                <button type="button" class="ua-btn" :disabled="changing" @click="closeMessage">{{ t('close') }}</button>
              </div>
            </article>
          </template>
        </div>
        <div class="ua-paging w-between">
          <span aria-live="polite">{{ number(offset + 1) }}–{{ number(offset + page.messages.length) }} {{ t('of') }} {{ number(page.total) }}</span>
          <div v-if="offset || page.total > limit" id="ua-pages" class="w-flex">
            <button type="button" :disabled="changing || !offset" :aria-label="t('prev')" @click="load(offset - limit)">
              <IonIcon :icon="chevronBackOutline" aria-hidden="true" />
            </button>
            <button type="button" :disabled="changing || offset + limit >= page.total" :aria-label="t('next')" @click="load(offset + limit)">
              <IonIcon :icon="chevronForwardOutline" aria-hidden="true" />
            </button>
          </div>
        </div>
        <ContactReplyDialog v-if="replying && message?.reply" :uid="message.uid" :uidvalidity="page.uidvalidity"
          :reply="message.reply" @close="closeReply" @denied="denied" />
      </template>
    </section>
  </div>
</template>

<style scoped>
.mail-folders { display: flex; flex-wrap: wrap; gap: 8px; }
.mail-folders button[aria-current=page] { background: var(--ua-wash); color: var(--ua-key); border-color: var(--ua-key); }
.mail-header strong { display: flex; align-items: center; gap: 8px; }
.mail-header strong ion-icon { flex: none; color: var(--ua-key); }
.mail-unread { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--ua-key); }
.mail-answer { margin-top: 16px; padding: 18px; background: var(--ua-tint); border-left: 3px solid var(--ua-key); }
.mail-answer h2 { margin-bottom: 12px; }
.inbox-row + .inbox-row { border-top: 1px solid var(--hair); }
.inbox-row .mail-header {
  width: 100%; padding: 18px 20px; text-align: left; border-radius: 0;
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) auto auto; gap: 12px;
}
.mail-header time { color: var(--sub); font-size: 13px; }
.mail-header > ion-icon { grid-column: -2; color: var(--sub); }
.mail-header[aria-expanded=true] { color: var(--ua-key); background: var(--ua-wash); }
.mail-header[aria-expanded=true] > ion-icon { transform: rotate(90deg); }
.mail-header[aria-expanded=false] :is(strong, bdi) { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.mail-header[aria-expanded=true], .mail-actions { overflow-wrap: anywhere; }
.mail-actions { margin-top: 20px; flex-wrap: wrap; }
.mail-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.65; max-width: 80ch; }
@container (max-width: 735px) {
  .inbox-row .mail-header { grid-template-columns: minmax(0, 1fr) auto; gap: 5px 10px; padding: 15px; }
  .mail-header :is(strong, bdi, time) { grid-column: 1; }
  .mail-header > ion-icon { grid-row: 1 / span 3; }
}
</style>
