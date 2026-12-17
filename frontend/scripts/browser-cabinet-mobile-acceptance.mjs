// Run against the local frontend started with Run Web.sh.
import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'

const origin = new URL(process.argv[2] || 'http://127.0.0.1:5173').origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ isMobile: true, hasTouch: true, locale: 'ru-RU' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const button = action => page.locator(`.room-tools [data-action="${action}"]`)
  const library = button('library')
  const paint = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

  // locator.tap() auto-scrolls the target into view and would mask the regression.
  async function point(locator) {
    const hit = await locator.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
      return { x, y, reachable: el.contains(document.elementFromPoint(x, y)) }
    })
    assert.ok(hit.reachable, `${locator} unreachable at (${hit.x}, ${hit.y}) in ${JSON.stringify(page.viewportSize())}`)
    return hit
  }
  async function tap(locator) {
    const { x, y } = await point(locator)
    await page.touchscreen.tap(x, y)
    await paint()
  }

  for (const [width, height, query] of [[390, 844, 'empty'], [320, 568, 'cart'], [390, 844, '']]) {
    await page.setViewportSize({ width, height })
    await page.goto(`${origin}/scripts/browser-cabinet-mobile.html?${query}`)
    await library.waitFor()
    await page.locator('.cabinet-room').evaluate(el => el.scrollIntoView({ block: 'nearest' }))
    await paint()
    await tap(library)
    assert.equal(await library.getAttribute('aria-pressed'), 'true')
    await point(button('home'))
    await tap(library)
    assert.equal(await library.getAttribute('aria-pressed'), 'false')
    await tap(library)
    if (query !== 'empty') {
      await tap(page.locator('[data-action="next"]'))
      await tap(page.locator('[data-object="m0"]'))
      assert.equal(await page.locator('dialog[open] h2').innerText(), 'Том 17')
      await tap(page.locator('.game-detail-close'))
    }
    await page.setViewportSize({ width: height, height: width })
    await paint()
    await point(library)
    await tap(button('home'))
    assert.equal(await library.getAttribute('aria-pressed'), 'false')
    await tap(library)
    await page.setViewportSize({ width, height })
    await paint()
    await tap(button('home'))
    assert.equal(await library.getAttribute('aria-pressed'), 'false')
    console.log(`Cabinet controls reachable after focus and rotation: ${width}×${height} ${query}`)
  }
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
