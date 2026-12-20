import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const { chromium, expect } = createRequire(new URL('../frontend/package.json', import.meta.url))('@playwright/test')
const origin = 'http://127.0.0.1:8181'
const app = 'https://app.worta.ru'
const policies = {
  closed: { mode: 'closed', registration_enabled: false, requires_approval: false },
  approval: { mode: 'approval', registration_enabled: true, requires_approval: true },
  open: { mode: 'open', registration_enabled: true, requires_approval: false },
}

function releases(version) {
  return {
    schema_version: 1,
    releases: [
      ['windows', 'windows-x86_64-' + version + '-setup.exe'],
      ['macos-arm', 'mac-arm-' + version + '.zip'],
      ['macos-intel', 'mac-intel-' + version + '.zip'],
    ].map(([platform, file]) => ({
      platform, version, status: 'available', url: 'https://worta.ru/app/nfprogress-' + file,
      message: 'Скачать WORTA ' + version,
    })),
  }
}

let browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { await browser.close() })

async function visit(t, state, javaScriptEnabled = true) {
  const page = await browser.newPage({ javaScriptEnabled, viewport: { width: 320, height: 800 }, reducedMotion: 'reduce' })
  t.after(() => page.close())
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.href === app + '/api/v1/auth/registration') {
      return route.fulfill({ json: state.policy, status: state.policy ? 200 : 503, headers: { 'Access-Control-Allow-Origin': origin } })
    }
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/releases.json') return route.fulfill({ json: state.manifest })
    const path = url.pathname === '/' ? '/index.html' : url.pathname
    return route.fulfill({ path: fileURLToPath(new URL('../landing' + path, import.meta.url)) })
  })
  await page.goto(origin)
  return page
}

async function checkLayout(page) {
  for (const width of [320, 390, 861, 1100, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    for (const box of await page.locator('.header-login a:visible, #contacts a').all()) {
      const { x, width: size } = await box.boundingBox()
      assert.ok(x >= 0 && x + size <= width, 'Ссылка должна поместиться при ширине ' + width)
    }
  }
}

test('Вход и контакты доступны без JavaScript, регистрации и ссылок на beta нет', async t => {
  const page = await visit(t, {}, false)
  await expect(page.locator('#register')).toBeHidden()
  await expect(page.locator('#access-link')).toHaveAttribute('href', app + '/login')
  await expect(page.locator('#contacts a[href="mailto:contact@worta.ru"]')).toBeVisible()
  await expect(page.locator('#contacts a[href$="#owner"]')).toHaveAttribute('href', app + '/legal/index.html#owner')
  await expect(page.locator('a[href*="beta"], .download-button')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText(/beta|бета/i)
  await checkLayout(page)
})

test('Режим обновляется в открытой вкладке, при сбое регистрация скрывается', async t => {
  const state = { policy: policies.closed, manifest: releases('6.0.10') }
  const page = await visit(t, state)
  for (const [policy, text, label] of [
    [policies.closed, 'Регистрация закрыта.'],
    [policies.open, 'Регистрация открыта.', 'Создать аккаунт'],
    [policies.approval, 'Регистрация по заявкам.', 'Подать заявку'],
    [{ ...policies.open, requires_approval: true }, 'Не удалось проверить'],
    [policies.open, 'Регистрация открыта.', 'Создать аккаунт'],
    [null, 'Не удалось проверить'],
  ]) {
    if (policy !== policies.closed) {
      state.policy = policy
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    }
    await expect(page.locator('.hero-footnote')).toContainText(text)
    await expect(page.locator('#register')).toBeVisible({ visible: !!label })
    await expect(page.locator('#access-action')).toContainText(label || 'Узнать о доступе')
    await expect(page.locator('#access-action')).toHaveAttribute('href', label ? app + '/register' : '#availability')
    await expect(page.locator('#access-link')).toHaveAttribute('href', app + (label ? '/register' : '/login'))
    if (policy === policies.approval) await expect(page.locator('#access-description')).toContainText('одобрения')
    if (policy && policy === policies[policy.mode]) await checkLayout(page)
  }
})

test('Ссылки сохраняют номер пакета, подписи показывают версию релиза', async t => {
  for (const version of ['5.6.2', '6.0.10']) {
    const manifest = releases(version)
    const page = await visit(t, { policy: policies.closed, manifest })
    await expect(page.locator('.download-button')).toHaveCount(3)
    for (const { platform, url } of manifest.releases) {
      const card = page.locator('[data-platform="' + platform + '"]')
      const label = version === '6.0.10' ? '6.0' : version
      await expect(card.locator('.download-version')).toHaveText('Версия ' + label)
      await expect(card.locator('.download-status')).toHaveText('Скачать worta ' + label)
      await expect(card.locator('.download-button')).toHaveAttribute('href', url)
    }
  }
})

test('Предварительные сборки не попадают в стабильные загрузки', async t => {
  for (const version of ['6.0.9', '6.0.0-beta.9', '6.0.10']) {
    const manifest = releases(version)
    if (version === '6.0.10') manifest.releases[0].url = manifest.releases[0].url.replace('/app/', '/app/beta/')
    const page = await visit(t, { policy: policies.closed, manifest })
    await expect(page.locator('#download-note')).toContainText('Не удалось загрузить')
    await expect(page.locator('.download-button')).toHaveCount(0)
  }
})
