// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'
import { publicLegalHtml } from './publicLegal'

it('publishes the two exact managed texts without scripts, forms or third-party assets', () => {
  const page = new JSDOM(publicLegalHtml()).window.document
  expect(page.querySelectorAll('script,form,iframe,img,link,object').length).toBe(0)
  expect(page.querySelector('meta[name=referrer]')?.getAttribute('content')).toBe('no-referrer')
  for (const link of page.querySelectorAll('a')) {
    expect(link.getAttribute('href')).toMatch(/^(\/|#(top|privacy|agreement)|mailto:contact@worta\.ru)$/)
  }
  expect(page.querySelector('#privacy time')?.textContent).toContain('2026-12-20.1')
  expect(page.querySelector('#agreement time')?.textContent).toContain('2026-12-20.2')
  for (const id of ['privacy', 'agreement']) {
    const expected = readFileSync(resolve('../backend/app/cloud/documents/' + id + '.ru.txt'), 'utf8').trim()
    const content = [...page.querySelectorAll('#' + id + ' > div > *')].map(e => e.textContent).join('\n\n')
    expect(content).toBe(expected)
    expect(page.querySelector('nav a[href="#' + id + '"]')).not.toBeNull()
  }
})
