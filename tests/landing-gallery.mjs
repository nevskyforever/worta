import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const { chromium, expect } = createRequire(new URL('../frontend/package.json', import.meta.url))('@playwright/test')
const origin = 'http://127.0.0.1:8181'
const app = 'https://app.worta.ru'
function desktopReleases(version) {
  return [
    ['windows', 'windows-x86_64-' + version + '-setup.exe'],
    ['macos-arm', 'mac-arm-' + version + '.zip'],
    ['macos-intel', 'mac-intel-' + version + '.zip'],
  ].map(([platform, file]) => ({
    platform, version, status: 'available', url: 'https://worta.ru/app/nfprogress-' + file,
    message: 'Скачать WORTA ' + version,
  }))
}
const releases = desktopReleases('5.6.2')

let browser
before(async () => { browser = await chromium.launch() })
after(async () => { await browser?.close() })

async function visit(t, state = {}) {
  const page = await browser.newPage({
    javaScriptEnabled: state.javaScriptEnabled ?? true, reducedMotion: 'reduce', colorScheme: 'light',
    viewport: { width: 320, height: 800 },
  })
  t.after(() => page.close())
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.href === app + '/api/v1/auth/registration') {
      const mode = state.mode ?? 'closed'
      if (mode === 'offline') return route.abort()
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': origin },
        status: mode === 'failure' ? 503 : 200,
        json: { mode: mode === 'mismatch' ? 'open' : mode, registration_enabled: mode !== 'closed',
          requires_approval: mode === 'approval' || mode === 'mismatch' },
      })
    }
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/releases.json') {
      return route.fulfill({ json: { schema_version: 1, releases: state.releases ?? releases, message: state.message } })
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname
    return route.fulfill({ path: fileURLToPath(new URL('../landing' + path, import.meta.url)) })
  })
  await page.goto(origin)
  return page
}

test('Вкладки галерей, листание, увеличение и возврат фокуса по Escape', async t => {
  const page = await visit(t)
  const dialog = page.getByRole('dialog')
  const image = dialog.locator('img')
  await expect(page.getByRole('tablist')).toHaveCount(2)
  for (const gallery of await page.locator('.gallery').all()) {
    const tabs = gallery.getByRole('tab')
    await tabs.nth(1).click()
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true')
    await tabs.last().click()
    await tabs.last().press('ArrowRight')
    await expect(tabs.first()).toBeFocused()
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    const panel = gallery.getByRole('tabpanel')
    await expect(panel).toHaveAttribute('id', await tabs.first().getAttribute('aria-controls'))
    const link = panel.getByRole('link')
    const original = await link.evaluate(a => a.href)
    await link.click()
    await expect(image).toHaveJSProperty('src', original)
    await page.keyboard.press('ArrowRight')
    await expect(image).toHaveJSProperty('src', await gallery.locator('figure a').nth(1).evaluate(a => a.href))
    await dialog.locator('.previous').click()
    await expect(image).toHaveJSProperty('src', original)
    const size = await image.evaluate(img => img.clientWidth)
    await image.click()
    await expect.poll(() => image.evaluate(img => img.clientWidth)).toBeGreaterThan(size)
    await dialog.locator('.viewer-image button').press('Enter')
    await expect.poll(() => image.evaluate(img => img.clientWidth)).toBe(size)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(link).toBeFocused()
  }
})

test('Мобильное меню закрывается по Escape, выбранная тема сохраняется', async t => {
  const page = await visit(t)
  const menu = page.locator('.menu-toggle')
  await menu.click()
  await page.locator('#primary-nav a').first().press('Escape')
  await expect(page.locator('#primary-nav')).toBeHidden()
  await expect(menu).toBeFocused()
  await page.locator('.theme-toggle').click()
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
})

test('Регистрация обновляется, шапка помещается на разных экранах', async t => {
  const state = { mode: 'closed' }
  const page = await visit(t, state)
  await expect(page.locator('#access-description')).toContainText('закрыта')
  for (const mode of ['closed', 'open', 'approval']) {
    if (mode !== state.mode) {
      state.mode = mode
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    }
    const enabled = mode !== 'closed'
    await expect(page.locator('#register')).toBeVisible({ visible: enabled })
    await expect(page.locator('#access-link')).toHaveAttribute('href', app + (enabled ? '/register' : '/login'))
    if (enabled) await expect(page.locator('#register')).toHaveAttribute('href', app + '/register')
    await expect(page.locator('#access-link span')).toHaveText({
      closed: 'Войти', open: 'Создать аккаунт', approval: 'Подать заявку',
    }[mode])
    if (mode === 'approval') await expect(page.locator('#access-description')).toContainText('одобрения')
    for (const width of [320, 375, 390, 768, 1024, 1152, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
      const logo = await page.locator('header .wordmark').boundingBox()
      for (const item of await page.locator('header a:visible, header button:visible').all()) {
        const box = await item.boundingBox()
        assert.ok(box.x >= 0 && box.x + box.width <= width, mode + ' — ' + width)
        assert.ok(box.y < logo.y + logo.height && box.y + box.height > logo.y, 'Шапка в одну строку при ширине ' + width)
      }
    }
  }
})

test('При сбое или противоречивом ответе регистрация снова скрыта, вход доступен', async t => {
  const state = { mode: 'open' }
  const page = await visit(t, state)
  for (const mode of ['failure', 'offline', 'mismatch']) {
    await expect(page.locator('#register')).toBeVisible()
    state.mode = mode
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(page.locator('#register')).toBeHidden()
    await expect(page.locator('#access-link')).toHaveAttribute('href', app + '/login')
    await expect(page.locator('#access-description')).toContainText('Не удалось проверить')
    state.mode = 'open'
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  }
  await expect(page.locator('#access-link')).toHaveAttribute('href', app + '/register')
})

test('Стабильные загрузки появляются только после проверки всего манифеста', async t => {
  const page = await visit(t)
  for (const { platform, url } of releases) {
    await expect(page.locator('[data-platform="' + platform + '"] a')).toHaveAttribute('href', url)
  }
  const invalid = { ...releases[0], url: releases[0].url.replace('worta.ru', 'example.org') }
  const broken = await visit(t, { releases: [invalid, ...releases.slice(1)] })
  await expect(broken.locator('#download-note')).toContainText('Не удалось')
  await expect(broken.locator('#download-grid a')).toHaveCount(0)
})

test('Кнопки сохраняют полную версию файла, посетитель видит 6.0', async t => {
  const stable = desktopReleases('6.0.10')
  const page = await visit(t, { releases: stable, message: 'Выберите установщик WORTA 6.0.10 для своей платформы.' })
  await expect(page.locator('#download-note')).toHaveText('Выберите установщик worta 6.0 для своей платформы.')
  await expect(page.locator('.download-button')).toHaveCount(3)
  for (const { platform, url } of stable) {
    const card = page.locator('[data-platform="' + platform + '"]')
    await expect(card.locator('.download-version')).toHaveText('Версия 6.0')
    await expect(card.locator('.download-status')).toHaveText('Скачать worta 6.0')
    await expect(card.locator('.download-status')).toBeHidden()
    await expect(card.locator('.download-button')).toHaveAttribute('href', url)
  }
  const mixed = await visit(t, { releases: [releases[0], ...stable.slice(1)] })
  await expect(mixed.locator('.download-version')).toHaveText(['Версия 5.6.2', 'Версия 6.0', 'Версия 6.0'])
  await expect(mixed.locator('[data-platform="windows"] a')).toHaveAttribute('href', releases[0].url)
})

test('Установщики на проверке и недоступные файлы не имеют ссылок', async t => {
  const stable = desktopReleases('6.0.10')
  const page = await visit(t, { releases: [
    { platform: 'windows', status: 'preparing', version: '6.0.10' },
    { platform: 'macos-arm', status: 'unavailable' },
    stable[2],
  ] })
  await expect(page.locator('a.download-button')).toHaveCount(1)
  await expect(page.locator('a.download-button')).toHaveAttribute('href', stable[2].url)
  await expect(page.locator('[data-platform="windows"] .download-status')).toHaveText('Версия 6.0 готовится.')
  await expect(page.locator('[data-platform="macos-arm"] .download-status')).toHaveText('Временно недоступно.')
})

test('Бета-версии не попадают в список стабильных загрузок', async t => {
  for (const version of ['6.0.9', '6.0.0-beta.9', '6.0.10']) {
    const entries = desktopReleases(version)
    if (version === '6.0.10') entries[0].url = entries[0].url.replace('/app/', '/app/beta/')
    const page = await visit(t, { releases: entries })
    await expect(page.locator('#download-note')).toContainText('Не удалось загрузить')
    await expect(page.locator('.download-button')).toHaveCount(0)
  }
})

test('Без JavaScript доступны снимки, навигация и вход', async t => {
  const page = await visit(t, { javaScriptEnabled: false })
  await expect(page.locator('#primary-nav')).toBeVisible()
  await expect(page.locator('#access-link')).toHaveAttribute('href', app + '/login')
  await expect(page.locator('#register')).toBeHidden()
  await expect(page.locator('.gallery .tabs:visible')).toHaveCount(0)
  await expect(page.locator('#contacts .email')).toHaveAttribute('href', 'mailto:contact@worta.ru')
  for (const anchor of ['owner', 'privacy', 'agreement']) {
    await expect(page.locator('#contacts a[href$="#' + anchor + '"]')).toHaveAttribute('href', app + '/legal/index.html#' + anchor)
  }
  await expect(page.locator('a[href*="beta"], .download-button')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(/beta|бета/i)
  for (const figure of await page.locator('.gallery figure').all()) {
    const image = figure.locator('a[href] img')
    await expect(image).toBeVisible()
    await image.evaluate(img => img.decode())
  }
})
