import { createPinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { adminApi, adminSession, type AdminAccess } from '@/api/admin'
import { SUPPORTED_LANGUAGES, useLocaleStore } from '@/stores/locale'
import AdminPage from '@/pages/AdminPage.vue'
import AdminDiagnostics from './AdminDiagnostics.vue'
import { diagnosticCopy } from './diagnosticCopy'
import { normalizeSummary, previewUpdates, series, type DiagnosticIssue, type DiagnosticSummary } from './diagnosticReports'

vi.mock('vue-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }))
enableAutoUnmount(afterEach)
afterEach(() => {
  adminSession.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const access: AdminAccess = { user_id: 'operator', is_owner: true, admin_level: 3, pending_invitations: 0 }
const issue: DiagnosticIssue = {
  id: 'a'.repeat(32), revision: 1, status: 'new', fixed_version: null,
  platform: 'windows', subsystem: 'sync', operation: 'save', error: 'Database', location: 'desktop_sync',
  daily: [{ date: '2026-12-01', version: '6.0.9', count: 15 }, { date: '2026-12-30', version: '6.0.10', count: 9 }],
}
const other: DiagnosticIssue = {
  ...issue, id: 'b'.repeat(32), revision: 5, platform: 'web', error: 'connection_failed', status: 'reopened',
  daily: [{ date: '2026-12-28', version: '6.0.10', count: 13 }],
}
const snapshot: DiagnosticSummary = { schema: 1, from: '2026-12-01', to: '2026-12-30', issues: [other, issue] }
const update = { id: issue.id, revision: 1, status: 'fixed', fixed_version: '6.0.11' }
const updateOther = { id: other.id, revision: 5, status: 'in_progress', fixed_version: null }
const pack = (...updates: unknown[]) => ({ schema: 1, updates })
const json = (...updates: unknown[]) => JSON.stringify(pack(...updates))
function globalMount() {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return { plugins: [pinia], stubs: { IonIcon: true, AdminMonitoring: true, MetricChart: true } }
}
async function setup(summary: object = snapshot) {
  const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
    .mockResolvedValueOnce(Response.json({ access_token: 'admin-access', refresh_token: 'refresh', access_expires_in: 60 }))
    .mockResolvedValueOnce(Response.json({ role: 'admin', status: 'active' }))
    .mockResolvedValueOnce(Response.json(summary))
  await adminSession.login('operator', 'test')
  const panel = mount(AdminDiagnostics, { props: { access }, global: globalMount() })
  await flushPromises()
  expect(transport.mock.calls.at(-1)?.[0]).toBe('/api/v1/admin/diagnostics/summary')
  expect(new Headers(transport.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer admin-access')
  transport.mockClear()
  return { panel, transport }
}
async function click(panel: VueWrapper, label: string) {
  const button = panel.findAll('button').find(item => item.text() === label)
  if (!button) throw new Error('Missing button ' + label)
  await button.trigger('click')
  await flushPromises()
}
async function submit(panel: VueWrapper) {
  await panel.get('dialog form').trigger('submit')
  await flushPromises()
}

it.each([true, false])('only shows the owner tab when ownership is %s', async is_owner => {
  vi.spyOn(adminApi, 'access').mockResolvedValue({ ...access, is_owner })
  const panel = mount(AdminPage, { global: globalMount() })
  await flushPromises()
  expect(panel.get('nav').text().includes('Ошибки')).toBe(is_owner)
})

it('validates reports before counting, comparing versions numerically or exporting', () => {
  const chart = series(normalizeSummary(snapshot))
  expect(chart.issues[0]?.firstVersion).toBe('6.0.9')
  expect(chart.versions).toEqual([['6.0.10', 22], ['6.0.9', 15]])
  expect(chart.platforms).toEqual([['windows', 24], ['web', 13]])
  expect([chart.reports(1), chart.reports(7), chart.reports(30)]).toEqual([9, 22, 37])
  expect(chart.daily).toHaveLength(30)
  for (const bad of [{ email: 'private' }, { issues: [issue, issue] }, { issues: [{ ...issue, raw: 'private' }] },
    { from: '2026-11-31' }, { issues: [{ ...issue, daily: [...issue.daily, ...issue.daily] }] }]) {
    expect(() => normalizeSummary({ ...snapshot, ...bad })).toThrow()
  }
  for (const key of Object.values(diagnosticCopy)) {
    expect(key).toHaveLength(SUPPORTED_LANGUAGES.length)
    expect(key.every(text => text.length > 0)).toBe(true)
  }
})

it('exports one group, all matches or the full snapshot with daily data and a separate import template', async () => {
  const { panel, transport } = await setup()
  const capture = vi.fn(() => 'blob:test')
  vi.stubGlobal('URL', class extends URL { static createObjectURL = capture })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  async function exported(label: string) {
    await click(panel, label)
    const [file] = capture.mock.calls.at(-1) as unknown as [Blob]
    return JSON.parse(await file.text())
  }
  expect(await exported('Выгрузить группу')).toEqual({ ...snapshot, issues: [issue] })
  await panel.get('select[aria-label="Версии"]').setValue('6.0.10')
  await panel.get('.groups > label input').setValue(true)
  expect(panel.findAll('.group')).toHaveLength(1)
  await panel.get('.actions input').setValue(true)
  expect(await exported('Выгрузить выбранные')).toEqual({ ...snapshot, issues: [other] })
  expect(await exported('Шаблон для выбранных')).toEqual(pack({ ...updateOther, status: 'reopened' }))
  expect(await exported('Выгрузить все отчёты')).toEqual(snapshot)
  expect(transport).not.toHaveBeenCalled()
  adminSession.clear()
  await flushPromises()
  expect(panel.find('.group').exists()).toBe(false)
})

it('rejects unknown fields, duplicates, stale revisions, invalid status combinations and partial imports', () => {
  expect(previewUpdates([json(update), json(updateOther)], snapshot.issues)).toHaveLength(2)
  expect(previewUpdates([JSON.stringify(pack(update, updateOther), null, 2)], snapshot.issues)).toHaveLength(2)
  expect(() => previewUpdates([json(update).replace('"schema":1', '"schema":2,"schema":1')], snapshot.issues)).toThrow()
  for (const bad of [json(update), json({ ...updateOther, revision: 1 }), json({ ...updateOther, note: 'SQL' }),
    json({ ...updateOther, status: 'fixed' }), json({ ...updateOther, status: 'done' }), json({ ...updateOther, fixed_version: '1.0.0' }),
    json({ ...updateOther, id: 'c'.repeat(32) }), json({ ...updateOther, status: 'fixed', fixed_version: '1.0' }), 'bad json']) {
    expect(() => previewUpdates([json(update), bad], snapshot.issues)).toThrow()
  }
})

it('pastes an update report and applies just the checked subset after confirmation', async () => {
  const { panel, transport } = await setup()
  await click(panel, 'Загрузить статусы')
  await panel.get('textarea').setValue(json(update, updateOther))
  await submit(panel)
  expect(transport).not.toHaveBeenCalled()
  expect(panel.get('dialog').text()).toContain('6.0.11')
  await panel.get('.changes input[value="' + other.id + '"]').setValue(false)
  transport.mockResolvedValueOnce(Response.json({ updated: 1 })).mockResolvedValueOnce(
    Response.json({ ...snapshot, issues: [other, { ...issue, ...update, revision: 2 }] }))
  await submit(panel)
  expect(transport).toHaveBeenCalledTimes(2)
  expect(transport.mock.calls[0]?.[0]).toBe('/api/v1/admin/diagnostics/statuses')
  expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual(pack(update))
  expect(panel.get('[role=status]').text()).toBe('Изменения сохранены')
  expect(panel.get('.state.fixed').text()).toContain('6.0.11')
})

it('refreshes all open issues across versions and platforms and excludes fixed groups', async () => {
  const { panel, transport } = await setup()
  const fixed = { ...issue, ...update, id: 'c'.repeat(32), revision: 2 }
  const active = { ...other, id: 'd'.repeat(32), status: 'in_progress' }
  transport.mockResolvedValueOnce(Response.json({ ...snapshot, issues: [issue, other, fixed, active] }))
  await panel.get('.filters select').setValue('web')
  await click(panel, 'Проверить нерешённые')
  expect(transport).toHaveBeenCalledOnce()
  expect(panel.findAll('.group')).toHaveLength(3)
  expect(panel.find('.state.fixed').exists()).toBe(false)
})

it('does not confirm a fix that was reopened before the read-back', async () => {
  const { panel, transport } = await setup()
  await click(panel, 'Загрузить статусы')
  await panel.get('textarea').setValue(json(update))
  await submit(panel)
  transport.mockResolvedValueOnce(Response.json({ updated: 1 })).mockResolvedValueOnce(
    Response.json({ ...snapshot, issues: [{ ...issue, revision: 3, status: 'reopened' }] }))
  await submit(panel)
  expect(panel.get('[role=alert]').text()).toContain('не подтверждена')
  expect(panel.text()).not.toContain('Изменения сохранены')
  expect(transport).toHaveBeenCalledTimes(2)
})

it('loads multiple JSON files and rejects a conflicting commit without pretending it was applied', async () => {
  const { panel, transport } = await setup()
  await click(panel, 'Загрузить статусы')
  const input = panel.get('input[type=file]')
  Object.defineProperty(input.element, 'files', { value: [
    new File([json(update)], 'first.json'), new File([json(updateOther)], 'second.json'),
  ] })
  await input.trigger('change')
  await submit(panel)
  expect(panel.findAll('.changes label')).toHaveLength(2)
  expect(transport).not.toHaveBeenCalled()
  transport.mockResolvedValueOnce(Response.json({ detail: { code: 'diagnostics_changed' } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ...snapshot, issues: [other] }))
  await submit(panel)
  expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual(pack(update, updateOther))
  expect(panel.get('[role=alert]').text()).toContain('Группы изменились')
  expect(panel.findAll('.group')).toHaveLength(1)
  expect(panel.text()).not.toContain('Изменения сохранены')
  expect(transport).toHaveBeenCalledTimes(2)
})

it('confirms a lost response by reading the exact revision without a second write', async () => {
  const { panel, transport } = await setup()
  await click(panel, 'Загрузить статусы')
  await panel.get('textarea').setValue(json(update))
  await submit(panel)
  transport.mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(
    Response.json({ ...snapshot, issues: [{ ...issue, ...update, revision: 2 }] }))
  await submit(panel)
  expect(transport).toHaveBeenCalledTimes(2)
  expect(transport.mock.calls[1]?.[1]?.body).toBeUndefined()
  expect(panel.get('[role=status]').text()).toBe('Изменения сохранены')
})

it('edits one status with a required version and treats an incomplete acknowledgment as unknown', async () => {
  const { panel, transport } = await setup()
  await panel.get('.group input').setValue(true)
  await click(panel, 'Сменить статус')
  await panel.get('dialog select').setValue('fixed')
  expect(panel.get('dialog [type=submit]').attributes('disabled')).toBeDefined()
  await panel.get('dialog input').setValue('6.0.15')
  await submit(panel)
  expect(panel.findAll('.changes label')).toHaveLength(1)
  transport.mockResolvedValueOnce(Response.json({ updated: 0 }))
  await submit(panel)
  expect(panel.get('[role=alert]').text()).toContain('не подтверждена')
  expect(panel.text()).not.toContain('Изменения сохранены')
})

it('distinguishes no reports from an unavailable service and revoked ownership', async () => {
  const { panel, transport } = await setup({ ...snapshot, issues: [] })
  expect(panel.text()).toContain('За этот период отчётов нет')
  transport.mockResolvedValueOnce(Response.json({ detail: { code: 'diagnostics_unavailable' } }, { status: 503 }))
  await click(panel, 'Обновить')
  expect(panel.get('[role=alert]').text()).toContain('Не удалось получить отчёты')
  await panel.setProps({ access: { ...access, is_owner: false } })
  expect(panel.get('[role=alert]').text()).not.toContain('Не удалось получить отчёты')
  await click(panel, 'Обновить')
  expect(transport).toHaveBeenCalledTimes(1)
})
