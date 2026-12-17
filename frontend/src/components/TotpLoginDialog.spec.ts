import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { adminSession } from '@/api/admin'
import { pendingTotp } from '@/api/totp'
import { browserAuthApi, userAuthApi } from '@/api/userAuth'
import { useLocaleStore } from '@/stores/locale'
import TotpLoginDialog from './TotpLoginDialog.vue'

const toCanvas = vi.hoisted(() => vi.fn())
vi.mock('qrcode', () => ({ toCanvas }))
vi.mock('vue-router', () => ({ useRoute: () => ({ fullPath: '/admin/login' }) }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const challenge = 'demo-challenge'
const uri = 'otpauth://totp/worta:test?secret=EXAMPLE&issuer=worta'
const tokens = { access_token: 'access', refresh_token: 'refresh', access_expires_in: 300 }
function dialog() {
  const pinia = createPinia()
  useLocaleStore(pinia).language = 'ru'
  return mount(TotpLoginDialog, { global: { plugins: [pinia] } })
}
const input = () => document.querySelector('dialog input') as HTMLInputElement
async function submit(code: string) {
  input().value = code
  input().dispatchEvent(new Event('input'))
  input().form!.dispatchEvent(new Event('submit'))
  await flushPromises()
}

beforeEach(() => {
  adminSession.clear()
  toCanvas.mockReset()
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})

afterEach(() => {
  pendingTotp.value?.cancel()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  adminSession.clear()
})

it('only opens admin access after QR setup and verification, without repeating credentials', async () => {
  const wrapper = dialog()
  const transport = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ detail: { code: 'totp_required', challenge, uri } }, 401))
    .mockResolvedValueOnce(json({ detail: { code: 'totp_invalid' } }, 401))
    .mockResolvedValueOnce(json(tokens))
    .mockResolvedValueOnce(json({ role: 'admin', status: 'active' }))

  const result = adminSession.login('test', 'example password')
  await vi.waitFor(() => expect(toCanvas).toHaveBeenCalledOnce())
  expect(toCanvas.mock.calls[0]?.[1]).toBe(uri)
  expect(adminSession.active()).toBe(false)
  expect(transport).toHaveBeenCalledTimes(1)
  await submit('000000')
  expect(input().value).toBe('')
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Код неверный')
  expect(adminSession.active()).toBe(false)
  await submit('001234')
  await result
  expect(JSON.parse(String(transport.mock.calls[2]?.[1]?.body))).toEqual({ challenge, code: '001234' })
  expect(adminSession.active()).toBe(true)
  expect(pendingTotp.value).toBeNull()
  expect(document.querySelector('canvas')).toBeNull()
  expect(document.body.textContent).not.toContain('EXAMPLE')
  wrapper.unmount()
})

it.each([false, true])('uses the original workspace channel, remembered=%s', async remembered => {
  const wrapper = dialog()
  const transport = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ detail: { code: 'totp_required', challenge } }, 401))
    .mockResolvedValueOnce(json(tokens))

  const result = (remembered ? browserAuthApi : userAuthApi).login('test', 'example password')
  await flushPromises()
  expect(document.querySelector('canvas')).toBeNull()
  await submit('123456')
  const response = await result
  expect(response.refresh_token).toBe(remembered ? null : 'refresh')
  expect(transport.mock.calls[1]?.[0]).toBe(remembered ? '/api/v1/auth/browser/login' : '/api/v1/auth/login')
  expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body))).toEqual({ challenge, code: '123456' })
  expect(transport).toHaveBeenCalledTimes(2)
  wrapper.unmount()
})

it('does not open a pending login after cancellation', async () => {
  const wrapper = dialog()
  const transport = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({ detail: { code: 'totp_required', challenge } }, 401))
  const result = adminSession.login('test', 'example password')
  await flushPromises()
  document.querySelector('dialog')!.dispatchEvent(new Event('cancel'))
  await expect(result).rejects.toMatchObject({ code: 'totp_cancelled' })
  expect(transport).toHaveBeenCalledTimes(1)
  expect(adminSession.active()).toBe(false)
  wrapper.unmount()
})

it('drops an enrollment QR returned after leaving the sign-in page', async () => {
  const wrapper = dialog()
  let release!: (response: Response) => void
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const result = adminSession.login('test', 'example password')
  wrapper.unmount()
  release(json({ detail: { code: 'totp_required', challenge, uri } }, 401))
  await expect(result).rejects.toMatchObject({ code: 'totp_cancelled' })
  expect(pendingTotp.value).toBeNull()
  expect(adminSession.active()).toBe(false)
})
