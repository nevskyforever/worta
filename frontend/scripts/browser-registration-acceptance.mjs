// Run through tests/test_web_registration.py with its isolated database and mail recorder.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'

const [origin, backend] = process.argv.slice(2)
for (const base of [origin, backend]) assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width: 375, height: 812 } })
  const external = new Set()
  const workers = []
  page.on('worker', worker => workers.push(new URL(worker.url()).origin))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) {
      external.add(url.origin)
      return route.abort()
    }
    if (url.pathname.startsWith('/api/')) {
      const response = await route.fetch({ url: backend + url.pathname + url.search, maxRedirects: 0 })
      return route.fulfill({ response })
    }
    if (route.request().isNavigationRequest()) {
      const response = await route.fetch()
      return route.fulfill({ response, headers: { ...response.headers(),
        'Content-Security-Policy': "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none'",
      } })
    }
    return route.continue()
  })
  await page.goto(origin + '/register')
  const submit = page.locator('form button[type=submit]')
  await page.locator('[autocomplete=username]').fill('BrowserWriter')
  await page.locator('input[type=email]').fill('browser-writer@example.com')
  for (const input of await page.locator('input[type=password]').all()) {
    await input.fill('fictional password for local acceptance')
  }
  await page.locator('.legal-document__confirmation input').check()
  assert(await submit.isDisabled())
  const challenge = page.waitForResponse(origin + '/api/v1/auth/registration/captcha')
  await page.locator('altcha-widget').getByRole('checkbox').click()
  assert.equal((await challenge).status(), 200)
  await page.locator('form button[type=submit]:enabled').waitFor()
  assert(workers.length > 0 && workers.every(host => host === origin))
  const signup = page.waitForResponse(origin + '/api/v1/auth/register')
  await submit.click()
  assert.equal((await signup).status(), 202)
  await page.locator('form p[role=status]').waitFor()
  assert.equal(external.size, 0)
  assert(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth))
  console.log(JSON.stringify({ pass: true }))
} finally {
  await browser.close()
}
