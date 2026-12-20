import { createPinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess, AdminLevel, AdminUser } from '@/api/admin'
import { ApiError } from '@/api/client'
import { useLocaleStore } from '@/stores/locale'
import AdminUsers from './AdminUsers.vue'
import AdminInvitations from './AdminInvitations.vue'
import AdminRegistration from './AdminRegistration.vue'

const api = vi.hoisted(() => ({
  users: vi.fn(),
  invitations: vi.fn(),
  issueInvitation: vi.fn(),
  revokeInvitation: vi.fn(),
  access: vi.fn(),
  registration: vi.fn(),
  saveRegistration: vi.fn(),
  limits: vi.fn(),
  saveLimits: vi.fn(),
  storage: vi.fn(),
  saveStorage: vi.fn(),
  saveUserStorage: vi.fn(),
  reserved: vi.fn(),
  userLimit: vi.fn(),
  lifecycle: vi.fn(),
  revoke: vi.fn(),
  changeRole: vi.fn(),
  deleteUser: vi.fn(),
}))
vi.mock('@/api/admin', () => ({ adminApi: api }))

function props(admin_level: AdminLevel, is_owner = false) {
  const access: AdminAccess = { user_id: 'owner', admin_level, is_owner, pending_invitations: 0 }
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return { props: { access }, global: { plugins: [pinia], stubs: { IonIcon: true } } }
}

function button(panel: VueWrapper, label: string) {
  const target = panel.findAll('button').find((b) => b.text() === label)
  if (!target) throw new Error('Missing button ' + label)
  return target
}

const settings = { mode: 'closed', max_users: 35, active_users: 8 }
const ordinary: AdminUser = {
  id: 'target',
  email: 'name@example.org',
  username: 'name',
  email_verified: true,
  role: 'user',
  status: 'active',
  created_at: '2026-01-01T10:20:30Z',
  admin_level: null,
  is_owner: false,
  invitation_pending: false,
  registration_mode_at_signup: 'approval',
  totp_enabled: false,
  effective_max_cloud_projects: 8,
  max_cloud_projects_override: null,
}
const group = (u: Partial<AdminUser>) => ({
  users: [{ ...ordinary, ...u }],
  counts: { active: 3, pending: 2, blocked: 0, rejected: 0 },
  total: 1,
  limit: 20,
  offset: 0,
})

beforeEach(() => {
  vi.resetAllMocks()
  api.users.mockResolvedValue(group({}))
  api.registration.mockResolvedValue(settings)
  api.reserved.mockResolvedValue([])
  api.invitations.mockResolvedValue([])
  api.access.mockResolvedValue({ pending_invitations: 4 })
  api.storage.mockResolvedValue({ quota_bytes: 26214400 })
  api.limits.mockResolvedValue({ max_cloud_projects: 8 })
  api.saveLimits.mockResolvedValue({ max_cloud_projects: 10 })
  api.saveRegistration.mockResolvedValue(settings)
})

describe('admin access and invitations', () => {
  it('lets level 1 invite by email without choosing a login or administrator privileges', async () => {
    const panel = mount(AdminInvitations, props(1))
    await flushPromises()
    expect(panel.find('#ua-send select').exists()).toBe(false)
    expect(panel.findAll('#ua-send input')).toHaveLength(1)
    await panel.get('input[type=email]').setValue('writer@example.org')
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(api.issueInvitation).toHaveBeenCalledWith('writer@example.org', null)
    expect(api.invitations).toHaveBeenCalledTimes(2)
  })

  it('pages history without duplicating invitations or using the page size as the pending count', async () => {
    const invitation = (n: number) => ({
      id: String(n),
      status: 'pending',
      email: 'e' + n + '@example.org',
      admin_level: null,
      expires_at: '2026-01-03T00:00:00Z',
    })
    api.invitations
      .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => invitation(i)))
      .mockResolvedValueOnce([invitation(99), invitation(100)])
    const panel = mount(AdminInvitations, props(1))
    await flushPromises()
    await button(panel, 'Показать ещё').trigger('click')
    await flushPromises()
    expect(api.invitations).toHaveBeenLastCalledWith(100)
    expect(panel.findAll('.ua-invrow')).toHaveLength(101)
    expect(panel.emitted('count')).toEqual([[4]])
  })

  it('confirms owner invitations with explicit rights and TOTP and reports delivery failure', async () => {
    api.issueInvitation.mockRejectedValueOnce(new ApiError(503, 'invitation_delivery_unavailable', ''))
    const panel = mount(AdminInvitations, props(3, true))
    await flushPromises()
    await panel.get('input').setValue('moderator@example.org')
    await panel.get('#ua-send select').setValue('2')
    await panel.get('form').trigger('submit')
    expect(api.issueInvitation).not.toHaveBeenCalled()
    expect(panel.text()).toContain('двухфакторной')
    expect(panel.get('.ua-ask').text()).toContain('Уровень 2')
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(api.issueInvitation).toHaveBeenCalledWith('moderator@example.org', 2)
    expect(panel.get('[role=alert]').text()).toContain('Не удалось отправить')
    expect(panel.text()).not.toContain('передано на отправку')
  })

  it('only changes mode on explicit confirmation and never includes mode in limit updates', async () => {
    const panel = mount(AdminRegistration, props(3, true))
    await flushPromises()
    await panel.get('[data-mode="approval"]').trigger('click')
    expect(panel.get('[data-mode="closed"]').attributes('aria-pressed')).toBe('true')
    expect(api.saveRegistration).not.toHaveBeenCalled()
    await button(panel, 'Отмена').trigger('click')
    expect(api.saveRegistration).not.toHaveBeenCalled()
    api.saveRegistration.mockResolvedValue({ ...settings, mode: 'open' })
    await panel.get('[data-mode="open"]').trigger('click')
    await button(panel, 'Изменить режим').trigger('click')
    await flushPromises()
    expect(api.saveRegistration).toHaveBeenCalledWith({ mode: 'open' })
    expect(panel.get('[data-mode="open"]').attributes('aria-pressed')).toBe('true')
    await panel.get('input[type=number]').setValue('0')
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(api.saveRegistration).toHaveBeenLastCalledWith({ max_users: 0 })
    await panel.get('input[type=number]').setValue('')
    await panel.get('form').trigger('submit')
    expect(api.saveRegistration).toHaveBeenLastCalledWith({ max_users: null })
  })

  it('keeps the previous mode visible when a change is refused', async () => {
    api.saveRegistration.mockRejectedValueOnce(new ApiError(403, 'insufficient_admin_permissions', ''))
    const panel = mount(AdminRegistration, props(3, true))
    await flushPromises()
    await panel.get('[data-mode="open"]').trigger('click')
    await button(panel, 'Изменить режим').trigger('click')
    await flushPromises()
    expect(panel.get('[data-mode="closed"]').attributes('aria-pressed')).toBe('true')
    expect(panel.get('[role=alert]').text()).toContain('Недостаточно прав')
  })

  it('blocks mode and protected name management for delegated administrators', async () => {
    const panel = mount(AdminRegistration, props(3))
    await flushPromises()
    expect(api.reserved).not.toHaveBeenCalled()
    expect(panel.findAll('[data-mode][disabled]')).toHaveLength(3)
    expect(panel.find('#ua-reserve').exists()).toBe(false)
    expect(api.saveRegistration).not.toHaveBeenCalled()
  })

  it('shows only limit controls to level 2', async () => {
    const panel = mount(AdminUsers, props(2))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    const row = panel.get('.ua-more')
    expect(row.text()).not.toMatch(/Заблокировать|Удалить аккаунт|Завершить сеансы|Права доступа/)
    await row.get('input').setValue('0')
    await row.get('form').trigger('submit')
    expect(api.userLimit).toHaveBeenCalledWith('target', 0)
  })

  it.each([
    { role: 'admin' as const, admin_level: 1 as const },
    { invitation_pending: true, username: '', status: 'pending' as const },
    { is_owner: true, role: 'admin' as const, admin_level: 3 as const },
  ])('does not expose mutations for protected accounts to level 3', async (u) => {
    api.users.mockResolvedValue(group(u))
    const panel = mount(AdminUsers, props(3))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    expect(panel.get('.ua-more').text()).not.toMatch(
      /Заблокировать|Удалить аккаунт|Завершить сеансы|Права доступа|Сохранить|Одобрить/,
    )
  })

  it('requires an exact login for deletion, including on delegated administrator accounts', async () => {
    api.users.mockResolvedValue(group({ role: 'admin', admin_level: 3 }))
    const panel = mount(AdminUsers, props(3, true))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    await button(panel, 'Удалить аккаунт').trigger('click')
    const confirm = panel.get('.ua-ask')
    expect(confirm.text()).toContain('облачные данные')
    await confirm.get('input').setValue('Name')
    await confirm.trigger('submit')
    expect(api.deleteUser).not.toHaveBeenCalled()
    await confirm.get('input').setValue('name')
    await confirm.trigger('submit')
    expect(api.deleteUser).toHaveBeenCalledWith('target', 'name')
  })

  it('confirms elevation for an existing user and shows updated rights', async () => {
    const panel = mount(AdminUsers, props(3, true))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    await panel.get('.ua-more select').setValue('3')
    await button(panel, 'Изменить права').trigger('click')
    expect(panel.get('.ua-ask').text()).toContain('Уровень 3')
    expect(api.changeRole).not.toHaveBeenCalled()
    await panel.get('.ua-ask').trigger('submit')
    await flushPromises()
    expect(api.changeRole).toHaveBeenCalledWith('target', 3)
    expect(api.users).toHaveBeenCalledTimes(2)
  })

  it('does not replace the latest listing with a stale response', async () => {
    let finish!: (value: ReturnType<typeof group>) => void
    api.users.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const panel = mount(AdminUsers, props(2))
    api.users.mockResolvedValueOnce(group({ username: 'newest' }))
    await panel.get('.ua-selects select').setValue('user')
    await flushPromises()
    expect(panel.text()).toContain('newest')
    finish(group({ username: 'obsolete' }))
    await flushPromises()
    expect(panel.text()).not.toContain('obsolete')
  })
})

describe('cloud storage limits', () => {
  const storage = { quota_bytes: 102400, override_bytes: 102400, used_bytes: 97280, free_bytes: 5120 }

  it('updates bytes independently and checks whole units before submitting', async () => {
    api.saveStorage.mockResolvedValue({ quota_bytes: 0 })
    const panel = mount(AdminRegistration, props(2))
    await flushPromises()
    const form = panel.get('.ua-storage-form')
    expect(form.get<HTMLInputElement>('input').element.value).toBe('25')
    expect(form.get<HTMLSelectElement>('select').element.value).toBe('2')
    await form.get('input').setValue('0.5')
    await form.trigger('submit')
    expect(api.saveStorage).not.toHaveBeenCalled()
    await form.get('input').setValue('0')
    await form.trigger('submit')
    await flushPromises()
    expect(api.saveStorage).toHaveBeenLastCalledWith(0)
    expect(api.saveLimits).not.toHaveBeenCalled()
    expect(api.saveRegistration).not.toHaveBeenCalled()
    await form.get('input').setValue('2')
    await form.get('select').setValue('3')
    await form.trigger('submit')
    expect(api.saveStorage).toHaveBeenLastCalledWith(2 * 1024 ** 3)
  })

  it('shows approaching accounts, filters server pages and allows a separate override reset', async () => {
    api.users.mockResolvedValue(group({ storage }))
    const panel = mount(AdminUsers, props(2))
    await flushPromises()
    expect(panel.get('.ua-storage-summary').attributes('data-level')).toBe('critical')
    expect(panel.get('.ua-storage-summary').text()).toContain('95 КиБ / 100 КиБ')
    await panel.get('.ua-storage-filter').trigger('click')
    expect(api.users).toHaveBeenLastCalledWith(expect.stringContaining('storage_warning=true'))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    const form = panel.get('.ua-storage-form')
    await form.get('input').setValue('0')
    await form.trigger('submit')
    await flushPromises()
    expect(api.saveUserStorage).toHaveBeenLastCalledWith('target', 0)
    await panel.get('.ua-ellipsis').trigger('click')
    await button(panel, 'Вернуть общий').trigger('click')
    expect(api.saveUserStorage).toHaveBeenLastCalledWith('target', null)
    expect(api.userLimit).not.toHaveBeenCalled()
  })

  it('hides the override on protected accounts and refuses malformed data', async () => {
    api.users.mockResolvedValueOnce(group({ storage, is_owner: true }))
      .mockResolvedValueOnce(group({ storage: { ...storage, override_bytes: 0 } }))
    const panel = mount(AdminUsers, props(2))
    await flushPromises()
    await panel.get('.ua-ellipsis').trigger('click')
    expect(panel.find('.ua-storage-form').exists()).toBe(false)
    await panel.get('.ua-storage-filter').trigger('click')
    await flushPromises()
    expect(panel.get('.ua-storage-summary').text()).toContain('Не удалось')
    await panel.get('.ua-ellipsis').trigger('click')
    expect(panel.find('.ua-storage-form').exists()).toBe(false)
    expect(api.saveUserStorage).not.toHaveBeenCalled()
  })
})
