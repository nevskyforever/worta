// Run against the local frontend started with Run Web.sh.
import assert from 'node:assert/strict'
import { chromium, webkit } from '@playwright/test'

const origin = new URL(process.argv[2] || 'http://127.0.0.1:5173').origin
assert.equal(new URL(origin).hostname, '127.0.0.1')

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({ locale: 'ru-RU', viewport: { width: 1920, height: 982 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const table = page.locator('.history-table-wrap')
    const rows = table.locator('tbody tr')
    for (const query of ['count=15', 'manual&count=30', 'count=2', 'count=0']) {
      await page.goto(`${origin}/scripts/browser-progress-layout.html?${query}`)
      await page.locator('.summary').waitFor()
      assert.equal(await page.locator('[data-metric]').count(), 13)
      const count = Number(new URLSearchParams(query).get('count'))
      assert.equal(await rows.count(), count)
      // Reproduce a style update on a mounted page whose slot was compiled
      // before the parent stylesheet added any scoped slot selectors.
      await page.locator('.progress-workspace').evaluate(section => {
        for (const name of section.getAttributeNames()) {
          if (name.startsWith('data-v-') && name.endsWith('-s')) section.removeAttribute(name)
        }
      })
      for (const width of [1920, 390, 1108, 1110, 1280]) {
        await page.setViewportSize({ width, height: 982 })
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const label = `${engine.name()} ${query} at ${width}px`
        const rect = selector => page.locator(selector).evaluate(node => node.getBoundingClientRect().toJSON())
        const history = await rect('.progress-body')
        const summary = await rect('.summary')
        assert.ok(summary.right <= width && history.right <= width, label)
        if (!count || width <= 1108) {
          assert.ok(history.bottom < summary.top, label)
          continue
        }
        // Check the visible borders. Equal outer grid tracks can hide a collapsed scroll area.
        const list = await rect('.history-table-wrap')
        const title = await rect('#progress-workspace-heading')
        const statsTitle = await rect('#statistics-heading')
        assert.ok(Math.abs(title.top - statsTitle.top) <= 1, label)
        assert.ok(history.right < summary.left, label)
        assert.ok(Math.abs(history.width - summary.width) <= 1, label)
        assert.ok(Math.abs(history.top - summary.top) <= 1, label)
        assert.ok(Math.abs(list.bottom - summary.bottom) <= 1, label)
        if (count === 15) assert.ok(list.height > 300, label)
        if (count >= 15) {
          await table.evaluate(el => { el.scrollTop = el.scrollHeight })
          assert.ok(await table.evaluate(el => el.scrollTop > 0), label)
          const header = await rect('.history-table th:first-child')
          const last = await rect('.history-table tbody tr:last-child')
          assert.ok(Math.abs(header.top - list.top) <= 2, label)
          assert.ok(last.top >= header.bottom && last.bottom <= list.bottom + 1, label)
          await table.evaluate(el => { el.scrollTop = 0 })
        }
      }
    }
    assert.deepEqual(errors, [])
    console.log(`${engine.name()} progress layout and scrolling passed`)
  } finally {
    await browser.close()
  }
}
