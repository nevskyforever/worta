// Run against the local frontend started with Run Web.sh.
import assert from 'node:assert/strict'
import { chromium, webkit } from '@playwright/test'

const origin = new URL(process.argv[2] || 'http://127.0.0.1:5173').origin
assert.equal(new URL(origin).hostname, '127.0.0.1')

for (const engine of [webkit, chromium]) {
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage({ locale: 'ru-RU' })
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
      for (const width of [1088, 390, 944, 1102]) {
        await page.setViewportSize({ width, height: 900 })
        const label = `${engine.name()} ${query} at ${width}px`
        const rect = selector => page.locator(selector).evaluate(node => node.getBoundingClientRect().toJSON())
        const history = await rect('.progress-body')
        const summary = await rect('.summary')
        assert.ok(summary.right <= width && history.right <= width, label)
        if (!count || width === 390) {
          assert.ok(history.bottom < summary.top, label)
          continue
        }
        // Check the visible borders. Equal outer grid tracks can hide a collapsed scroll area.
        const list = await rect('.history-table-wrap')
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
