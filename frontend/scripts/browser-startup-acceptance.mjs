// Run against Run Web.sh or a clean production build served on loopback.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'

const origin = new URL(process.argv[2] || 'http://127.0.0.1:5173').origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
const main = /\/(?:src\/main\.ts|assets\/main-[\w-]+\.js)(?:\?|$)/
const browser = await chromium.launch()
try {
  const page = await browser.newPage({
    locale: 'ru-RU', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  })
  const screen = page.locator('#worta-startup')
  const password = page.locator('input[type="password"]:visible').first()
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  await page.addInitScript(() => localStorage.setItem('worta.remember', '1'))
  const restore = '**/api/v1/auth/browser/restore'
  const bundle = Promise.withResolvers()
  const session = Promise.withResolvers()
  await page.route(main, async route => {
    await bundle.promise
    await route.continue()
  })
  await page.route(restore, async route => {
    await session.promise
    await route.fulfill({ status: 401, json: { detail: 'unauthorized' } })
  })
  const mainRequested = page.waitForRequest(main)
  await page.goto(origin, { waitUntil: 'commit' })
  await screen.waitFor()
  await mainRequested
  assert.equal(await screen.getByRole('status').textContent(), 'Загрузка…')
  const color = element => element.evaluate(el => getComputedStyle(el).color)
  const brand = await color(screen.locator('strong'))
  assert.equal(await password.count(), 0)
  const sessionRequested = page.waitForRequest(restore)
  bundle.resolve()
  await sessionRequested
  assert.ok(await screen.isVisible())
  assert.equal(await password.count(), 0)
  const restored = page.waitForResponse(restore)
  session.resolve()
  await restored
  await page.waitForURL('**/login')
  await screen.waitFor({ state: 'detached' })
  await password.waitFor()
  assert.equal(await color(page.locator('.web-account h1')), brand)
  assert.equal(await page.evaluate(() => localStorage.getItem('worta.remember')), null)
  assert.deepEqual(errors, [])

  const retryPage = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce' })
  await retryPage.addInitScript(() => {
    localStorage.setItem('nfprogress.language', 'pt-BR')
    localStorage.setItem('nfprogress.theme', 'dark')
  })
  await retryPage.route(main, route => route.abort(), { times: 1 })
  await retryPage.goto(origin + '/login', { waitUntil: 'commit' })
  const fallback = retryPage.locator('#worta-startup[data-error]')
  const retry = fallback.getByRole('link', { name: 'Tentar novamente' })
  await retry.waitFor()
  assert.equal(await fallback.getAttribute('lang'), 'pt-BR')
  assert.equal(await fallback.getAttribute('data-theme'), 'dark')
  const darkBrand = await color(fallback.locator('strong'))
  assert.equal(await fallback.locator('.track').isVisible(), false)
  await retry.click()
  await retryPage.locator('input[type="password"]:visible').first().waitFor()
  await retryPage.locator('#worta-startup').waitFor({ state: 'detached' })
  assert.equal(await color(retryPage.locator('.web-account h1')), darkBrand)

  await page.goto(origin + '/admin/login')
  await page.locator('input[type="password"]:visible').first().waitFor()
  await screen.waitFor({ state: 'detached' })
  console.log('Startup visible before app and during session restore, login, localized retry and admin OK')
} finally {
  await browser.close()
}
