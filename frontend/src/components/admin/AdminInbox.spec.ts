import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { adminSession } from '@/api/admin'
import { useLocaleStore } from '@/stores/locale'
import AdminPage from '@/pages/AdminPage.vue'

vi.mock('vue-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
enableAutoUnmount(afterEach)
afterEach(() => {
  adminSession.clear()
  vi.restoreAllMocks()
})

const inbox = '/api/v1/admin/contact/inbox'
const state = { read: true, answered: false, folder: 'inbox', can_manage: true }
const header = { ...state, uid: '7', sender: 'Reader <writer@example.test>', subject: 'Помощь <script>', date: '', size: 125 }
const first = { uidvalidity: '103', total: 1, messages: [header] }
const reply = { recipient: 'writer@example.test', subject: 'Re: Помощь', signature: 'С уважением,\nкоманда worta', confirmation: 'opaque-confirmation' }
const letter = { ...header, replies: [], copy_missing: false, text: '<img src="https://tracking.invalid/">\nПривет!', reply, truncated: false }
const failure = (status: number, code: string) => Response.json({ detail: { code, message: 'do not display' } }, { status })

function button(panel: VueWrapper, label: string) {
  const found = panel.findAll('button').find(item => item.text() === label)
  if (!found) throw new Error('Missing button ' + label)
  return found
}
async function click(panel: VueWrapper, label: string) {
  await button(panel, label).trigger('click')
  await flushPromises()
}
async function setup(owner = true) {
  const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
    .mockResolvedValueOnce(Response.json({ access_token: 'admin-access', refresh_token: 'refresh', access_expires_in: 60 }))
    .mockResolvedValueOnce(Response.json({ role: 'admin', status: 'active' }))
    .mockResolvedValueOnce(Response.json({ user_id: 'operator', is_owner: owner, admin_level: 3, pending_invitations: 0 }))
  await adminSession.login('operator', 'test')
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  const panel = mount(AdminPage, { global: { plugins: [pinia], stubs: { IonIcon: true, AdminMonitoring: true } } })
  await flushPromises()
  expect(transport).toHaveBeenCalledTimes(3)
  transport.mockClear()
  return { panel, transport }
}
async function openLetter() {
  const { panel, transport } = await setup()
  transport.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(letter))
  await click(panel, 'Почта')
  await panel.get('.mail-header').trigger('click')
  await flushPromises()
  return { panel, transport }
}

it('does not expose mail to level 3 administrators who are not the owner', async () => {
  const { panel, transport } = await setup(false)
  expect(panel.text()).toContain('Регистрация')
  expect(panel.text()).not.toContain('Почта')
  expect(panel.text()).not.toContain('contact@worta.ru')
  expect(transport).not.toHaveBeenCalled()
})

it('loads only on demand and shows plain text without loading external content or rendering the reply token', async () => {
  const { panel, transport } = await openLetter()
  expect(transport.mock.calls.map(call => call[0])).toEqual([inbox + '?folder=inbox&offset=0&limit=20', inbox + '/7?uidvalidity=103'])
  for (const [, options] of transport.mock.calls) {
    expect(options).toMatchObject({ cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error' })
    expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer admin-access')
  }
  expect(panel.get('.mail-text').element.textContent).toBe(letter.text)
  expect(panel.find('.inbox-row img, .inbox-row script, .inbox-row a').exists()).toBe(false)
  expect(panel.html()).not.toContain(reply.confirmation)
  await click(panel, 'Закрыть')
  expect(panel.find('.mail-text').exists()).toBe(false)
  await click(panel, 'Мониторинг')
  expect(panel.text()).not.toContain(header.sender)
})

it('pages the inbox, refreshes the first page and treats an empty inbox separately from failures', async () => {
  const { panel, transport } = await setup()
  const messages = Array.from({ length: 20 }, (_, i) => ({ ...header, uid: String(21 - i) }))
  transport.mockResolvedValueOnce(Response.json({ ...first, messages, total: 21 }))
    .mockResolvedValueOnce(Response.json({ ...first, total: 21, messages: [{ ...header, uid: '1' }] }))
    .mockResolvedValueOnce(Response.json({ ...first, total: 0, messages: [] }))
  await click(panel, 'Почта')
  expect(panel.findAll('.mail-header')).toHaveLength(20)
  await panel.get('[aria-label="Следующая страница"]').trigger('click')
  await flushPromises()
  expect(transport.mock.calls[1]?.[0]).toBe(inbox + '?folder=inbox&offset=20&limit=20')
  expect(panel.text()).toContain('21–21 из 21')
  await click(panel, 'Обновить')
  expect(transport.mock.calls[2]?.[0]).toBe(inbox + '?folder=inbox&offset=0&limit=20')
  expect(panel.get('[role=status]').text()).toContain('Входящих писем нет')
})

it.each([
  [503, 'contact_mail_unconfigured', 'не настроено'],
  [502, 'contact_mail_unavailable', 'недоступна'],
  [403, 'insufficient_admin_permissions', 'Недостаточно прав'],
] as const)('reports mail failure %s without echoing backend errors', async (status, code, label) => {
  const { panel, transport } = await setup()
  transport.mockResolvedValueOnce(failure(status, code))
  await click(panel, 'Почта')
  expect(panel.get('[role=alert]').text()).toContain(label)
  expect(panel.text()).not.toContain('do not display')
  expect(panel.text()).not.toContain('Входящих писем нет')
})

it('rejects stale mailbox details, indicates truncated messages and respects missing reply permissions', async () => {
  const { panel, transport } = await setup()
  transport.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(failure(409, 'contact_mail_changed'))
    .mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json({ ...letter, reply: null, truncated: true }))
  await click(panel, 'Почта')
  await panel.get('.mail-header').trigger('click')
  await flushPromises()
  expect(panel.text()).not.toContain(header.sender)
  expect(panel.get('[role=alert]').text()).toContain('Обновите')
  await click(panel, 'Обновить')
  await panel.get('.mail-header').trigger('click')
  await flushPromises()
  expect(panel.text()).toContain('Показано только начало')
  expect(panel.text()).toContain('нельзя ответить')
  expect(panel.find('dialog').exists()).toBe(false)
})

it('aborts the outstanding request when the owner leaves the tab and ignores its late result', async () => {
  const { panel, transport } = await setup()
  let finish!: (response: Response) => void
  transport.mockResolvedValueOnce(Response.json(first)).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await click(panel, 'Почта')
  await panel.get('.mail-header').trigger('click')
  const signal = transport.mock.calls[1]?.[1]?.signal
  await click(panel, 'Мониторинг')
  expect(signal?.aborted).toBe(true)
  finish(Response.json(letter))
  await flushPromises()
  expect(panel.text()).not.toContain('Привет!')
})

it('clears the letter and unsent draft on session invalidation', async () => {
  const { panel, transport } = await openLetter()
  await click(panel, 'Ответить')
  await panel.get('textarea').setValue('Черновик')
  adminSession.clear()
  await flushPromises()
  expect(panel.find('dialog').exists()).toBe(false)
  expect(panel.text()).not.toContain(header.sender)
  expect(panel.text()).not.toContain('Привет!')
  expect(transport).toHaveBeenCalledTimes(2)
})

it('fixes the addressing and signature, allows only body edits and sends once after explicit preview and confirmation', async () => {
  const { panel, transport } = await openLetter()
  await click(panel, 'Ответить')
  expect(panel.get('dialog').text()).toContain(reply.recipient)
  expect(panel.get('dialog').text()).toContain(reply.subject)
  expect(panel.findAll('dialog input, dialog textarea, dialog select')).toHaveLength(1)
  await panel.get('textarea').setValue('  ')
  expect(button(panel, 'Предпросмотр письма').attributes('disabled')).toBeDefined()
  await panel.get('textarea').setValue('Черновик')
  await click(panel, 'Предпросмотр письма')
  await click(panel, 'Изменить текст')
  await panel.get('textarea').setValue('  Ответ <i>текстом</i>  ')
  await click(panel, 'Предпросмотр письма')
  expect(panel.get('.reply-body').element.textContent).toBe('Ответ <i>текстом</i>\n\n' + reply.signature)
  expect(panel.find('.reply-body i').exists()).toBe(false)
  expect(panel.html()).not.toContain(reply.confirmation)
  expect(transport).toHaveBeenCalledTimes(2)
  transport.mockResolvedValueOnce(Response.json({ code: 'contact_mail_reply_accepted' }))
  const submit = button(panel, 'Подтвердить отправку')
  await Promise.all([submit.trigger('click'), submit.trigger('click')])
  await flushPromises()
  expect(transport).toHaveBeenCalledTimes(3)
  expect(transport.mock.calls[2]?.[0]).toBe(inbox + '/7/reply?uidvalidity=103')
  expect(transport.mock.calls[2]?.[1]?.method).toBe('POST')
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({ text: 'Ответ <i>текстом</i>', confirmation: reply.confirmation })
  expect(panel.get('dialog [role=status]').text()).toContain('Доставка не подтверждена')
  transport.mockResolvedValueOnce(Response.json({ ...letter, answered: true, replies: [
    { text: 'Сохранённая копия', date: '2026-03-03T11:00:00Z' },
  ] }))
  await panel.get('dialog button').trigger('click')
  await flushPromises()
  expect(panel.find('dialog').exists()).toBe(false)
  expect(panel.get('.mail-answer .mail-text').text()).toBe('Сохранённая копия')
  expect(transport.mock.calls[3]?.[0]).toBe(inbox + '/7?uidvalidity=103')
  expect(transport.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1)
})

it.each([
  [409, 'contact_mail_reply_duplicate', 'уже пытались'],
  [502, 'contact_mail_reply_uncertain', 'неизвестен'],
  [401, 'invalid_token', 'Недостаточно прав'],
  [0, 'network_error', 'неизвестен'],
] as const)('does not retry a failed or uncertain send (%s)', async (status, code, message) => {
  const { panel, transport } = await openLetter()
  await click(panel, 'Ответить')
  await panel.get('textarea').setValue('Ответ')
  await click(panel, 'Предпросмотр письма')
  if (status) transport.mockResolvedValueOnce(failure(status, code))
  else transport.mockRejectedValueOnce(new Error('Disconnected'))
  await click(panel, 'Подтвердить отправку')
  expect(panel.get('[role=alert]').text()).toContain(message)
  expect(panel.text()).not.toContain('Подтвердить отправку')
  expect(panel.text()).not.toContain('do not display')
  expect(transport).toHaveBeenCalledTimes(3)
})

it('only marks a message as read after opening it and only removes its unread indicator after confirmation', async () => {
  const { panel, transport } = await setup()
  let finish!: (response: Response) => void
  transport.mockResolvedValueOnce(Response.json({ ...first, messages: [{ ...header, read: false }] }))
    .mockResolvedValueOnce(Response.json({ ...letter, read: false }))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await click(panel, 'Почта')
  expect(transport).toHaveBeenCalledOnce()
  expect(panel.find('.mail-unread').exists()).toBe(true)
  await panel.get('.mail-header').trigger('click')
  await flushPromises()
  expect(panel.find('.mail-unread').exists()).toBe(true)
  expect(transport.mock.calls[2]?.[0]).toBe(inbox + '/7/state?uidvalidity=103')
  expect(transport.mock.calls[2]?.[1]?.method).toBe('POST')
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({ action: 'read' })
  finish(Response.json(state))
  await flushPromises()
  expect(panel.find('.mail-unread').exists()).toBe(false)
  transport.mockResolvedValueOnce(Response.json(first))
  await click(panel, 'Прочитанные')
  expect(transport.mock.calls[3]?.[0]).toBe(inbox + '?folder=read&offset=0&limit=20')
  expect(panel.find('.mail-text').exists()).toBe(false)
})

it('shows the original above confirmed replies, without converting any text to HTML', async () => {
  const { panel, transport } = await setup()
  const answers = [{ text: 'Первый ответ', date: '2026-04-04T10:00:00Z' },
    { text: 'Второй ответ <img src="https://tracking.invalid/">', date: '2026-04-04T10:02:00Z' }]
  transport.mockResolvedValueOnce(Response.json(first))
    .mockResolvedValueOnce(Response.json({ ...first, messages: [{ ...header, answered: true }] }))
    .mockResolvedValueOnce(Response.json({ ...letter, answered: true, replies: answers }))
  await click(panel, 'Почта')
  await click(panel, 'С ответом')
  expect(transport.mock.calls[1]?.[0]).toBe(inbox + '?folder=answered&offset=0&limit=20')
  await panel.get('.mail-header').trigger('click')
  await flushPromises()
  expect(panel.findAll('.mail-text').map(item => item.element.textContent)).toEqual([letter.text, ...answers.map(item => item.text)])
  expect(panel.find('.mail-answer img').exists()).toBe(false)
  expect(transport).toHaveBeenCalledTimes(3)
})

it.each([['spam', 'В спам', 'Спам'], ['trash', 'В удалённые', 'Удалённые']])(
  'moves mail to %s and restores it using explicit non-destructive state changes', async (folder, action, label) => {
    const { panel, transport } = await openLetter()
    const empty = { ...first, messages: [], total: 0 }
    transport.mockResolvedValueOnce(Response.json({ ...state, folder })).mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ ...first, messages: [{ ...header, folder }] }))
      .mockResolvedValueOnce(Response.json({ ...letter, reply: null, folder }))
      .mockResolvedValueOnce(Response.json(state)).mockResolvedValueOnce(Response.json(empty))
    await click(panel, action!)
    expect(panel.find('.mail-header').exists()).toBe(false)
    await click(panel, label!)
    expect(transport.mock.calls[4]?.[0]).toBe(inbox + '?folder=' + folder + '&offset=0&limit=20')
    await panel.get('.mail-header').trigger('click')
    await flushPromises()
    expect(panel.text()).not.toContain('Ответить')
    await click(panel, 'Вернуть во входящие')
    expect(panel.get('[role=status]').text()).toContain('В этой папке нет писем')
    expect(transport.mock.calls.filter(call => call[1]?.method === 'POST').map(call =>
      JSON.parse(String(call[1]?.body)))).toEqual([{ action: folder }, { action: 'restore' }])
    expect(transport.mock.calls.some(call => call[1]?.method === 'DELETE')).toBe(false)
  })

it('keeps state unchanged after an unconfirmed move and does not retry', async () => {
  const { panel, transport } = await openLetter()
  transport.mockRejectedValueOnce(new Error('offline'))
  await click(panel, 'В удалённые')
  expect(panel.get('[role=alert]').text()).toContain('Перемещение не подтверждено')
  expect(panel.get('.mail-text').element.textContent).toBe(letter.text)
  expect(transport).toHaveBeenCalledTimes(3)
})

it('reports accepted mail with a missing copy and never fabricates a saved reply', async () => {
  const { panel, transport } = await openLetter()
  transport.mockResolvedValueOnce(Response.json({ code: 'contact_mail_reply_accepted_without_copy' }))
    .mockResolvedValueOnce(Response.json({ ...letter, answered: true, copy_missing: true }))
  await click(panel, 'Ответить')
  await panel.get('textarea').setValue('Текст письма')
  await click(panel, 'Предпросмотр письма')
  await click(panel, 'Подтвердить отправку')
  expect(panel.get('dialog [role=status]').text()).toContain('копию сохранить не удалось')
  await panel.get('dialog button').trigger('click')
  await flushPromises()
  expect(panel.text()).toContain('Копия ответа недоступна')
  expect(panel.find('.mail-answer').exists()).toBe(false)
  expect(transport.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1)
})
