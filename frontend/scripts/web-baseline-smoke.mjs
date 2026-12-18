/** Check the public Web boundary against a loopback build and disposable profile. */
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'

const origin = new URL(process.argv[2] || 'http://127.0.0.1:4173').origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
assert.ok(process.argv.includes('--synthetic-profile'), 'Requires an isolated synthetic profile.')
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const errors = []
  const legacyRequests = []
  page.on('pageerror', error => errors.push(error.name))
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (/^\/api\/(?!v[123]\/)/.test(pathname)) legacyRequests.push(pathname)
  })
  await page.addInitScript(() => {
    window.addEventListener('unhandledrejection', () => { document.documentElement.dataset.unhandledRejection = 'true' })
  })
  const card = page.getByTestId('browser-cloud-account')
  const username = card.locator('[autocomplete="username"]')
  const password = card.locator('[autocomplete="current-password"]')
  const submit = card.locator('form button[type="submit"]')
  async function expectLocked() {
    await expect(page).toHaveURL(origin + '/login')
    await expect(card.locator('[data-status="logged_out"]')).toBeVisible()
    await expect(page.locator('.app-shell--cloud.app-shell--locked')).toBeVisible()
    await expect(page.locator('.sidebar, .mobile-navigation, [data-testid="server-cloud-project-catalog"]')).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveAttribute('data-unhandled-rejection', 'true')
    await expect(page.locator('#local-sync-unavailable-title, #diagnostics-title')).toHaveCount(0)
  }

  // An unauthenticated Web client must never enter a local Desktop route.
  const routes = ['/', '/cloud', '/projects', '/projects/synthetic',
    '/projects/synthetic/stages/one', '/projects/synthetic/notes', '/projects/synthetic/document',
    '/projects/synthetic/stages/one/document', '/texts', '/maps', '/notes',
    '/notes/synthetic', '/maps/synthetic', '/game', '/integrations', '/help', '/settings']
  for (const route of routes) {
    await page.goto(origin + route)
    await expectLocked()
    await expect(username).toBeVisible()
    await expect(password).toBeVisible()
    await expect(submit).toBeDisabled()
  }
  const nativeState = await page.evaluate(() => ({
    platform: document.documentElement.dataset.platform,
    tauriAbsent: typeof window.__TAURI_INTERNALS__ === 'undefined',
    capacitorNative: window.Capacitor?.isNativePlatform?.() ?? false,
  }))
  assert.deepEqual(nativeState, { platform: 'web', tauriAbsent: true, capacitorNative: false })

  // Fail the real login request at the network boundary, without sending credentials.
  let attempts = 0
  await page.route('**/api/v1/auth/login', async route => {
    if (route.request().method() === 'POST') attempts++
    await route.abort('internetdisconnected')
  })
  await username.fill('SyntheticBrowser')
  await password.fill('synthetic-offline-only')
  await submit.click()
  await expect(card.getByRole('alert')).toBeVisible()
  await expectLocked()
  assert.equal(attempts, 1)
  await page.goto(origin + '/admin')
  await expect(page).toHaveURL(origin + '/admin/login')
  await expect(page.locator('input').first()).toBeVisible()
  assert.deepEqual(legacyRequests, [])
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ result: 'PASS', nativeState, routes, features: ['login', 'admin gate', 'network failure'] }))
} finally {
  await browser.close()
}
