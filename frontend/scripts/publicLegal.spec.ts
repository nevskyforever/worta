// @vitest-environment node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { publicLegalHtml, publicLegalPage } from './publicLegal'

// Shared release pins are verified independently in test_cloud_legal_acceptance.py.
const closed = '69e4205114e118ed62c459741518a405a1df75f8b6babcf8ad3c7410f142473d'
const review = 'e0e40e3a69b2214b46e84c4690fd87b96d750ebc6aebbe31fc2bb5f2f4b2e04b'
const stable = '3fd2a58cf2e4712fcf0a4e25e8a6114c4b5a37b36548596126a2f3667b4890c5'
const registration = '2c46b430e77163905db5e914a4b0bff7b4d9940477853bd575477a10dce26526'
const choice = '19708e41012ab2000714ed2c5bddcf3002799ebd56f9275c4ff23b792c2c2f2f'
const address = 'Город тестов, <script>test()</script> & "Тестовый дом" $&'

it.each([
  { approval: undefined, files: ['warning'] },
  { approval: closed, files: ['privacy.closed', 'agreement.closed', 'warning'] },
  { approval: review, files: ['privacy', 'agreement', 'consent', 'beta'] },
  { approval: stable, files: ['privacy.stable', 'agreement.stable'] },
  { approval: registration, files: ['privacy.registration', 'agreement.registration'] },
  { approval: choice, files: ['privacy.choice', 'agreement.choice'] },
])('publishes the matching documents without scripts, forms or third-party assets for $files', ({ approval, files }) => {
  const page = new JSDOM(publicLegalHtml(approval)).window.document
  expect(page.querySelectorAll('script,form,iframe,img,link,object').length).toBe(0)
  expect(page.querySelector('meta[name=referrer]')?.getAttribute('content')).toBe('no-referrer')
  for (const link of page.querySelectorAll('a')) {
    if (!approval && link.getAttribute('href') === '/api/v1/legal/documents/public') continue
    expect(link.getAttribute('href')).toMatch(/^(\/|#(top|privacy|agreement|beta|consent|owner)|mailto:contact@worta\.ru)$/)
  }
  const articles = [...page.querySelectorAll('article')]
  expect(articles).toHaveLength(files.length)
  for (const [index, article] of articles.entries()) {
    const expected = readFileSync(resolve('../backend/app/cloud/documents/' + files[index] + '.ru.txt'), 'utf8')
      .replace(/\r\n?/g, '\n').trim()
    const content = [...article.querySelectorAll('div > *')].map(e => e.textContent).join('\n\n')
    expect(content).toBe(expected)
    expect(page.querySelector('nav a[href="#' + article.id + '"]')).not.toBeNull()
  }
  if (approval === stable || approval === registration || approval === choice) {
    const revision = approval === choice ? '2026-12-30.4' : approval === registration ? '2026-12-30.3' : '2026-12-20.7'
    expect(page.querySelector('nav a[href="#owner"]')).not.toBeNull()
    expect(page.querySelector('address#owner a')?.getAttribute('href')).toBe('mailto:contact@worta.ru')
    expect(page.querySelector('#privacy time')?.textContent).toContain(revision)
    expect(page.querySelector('#agreement time')?.textContent).toContain(revision)
    expect(page.body.textContent).not.toMatch(/закрыт[оа-я]* тестирован|регистрация закрыта/i)
  } else {
    expect(page.getElementById('owner')).toBeNull()
    expect(page.body.textContent).not.toContain(address)
  }
})

it('uses only the public email even if a legacy address is configured', () => {
  const env = { WORTA_LEGAL_SET_SHA256: stable }
  expect(publicLegalPage('build', env)).toBeTruthy()
  const plugin = publicLegalPage('build', { ...env, WORTA_OWNER_PUBLIC_ADDRESS: address })
  const emitFile = vi.fn()
  if (plugin && typeof plugin.generateBundle === 'function') {
    Reflect.apply(plugin.generateBundle, { emitFile }, [])
  }
  expect(emitFile).toHaveBeenCalledOnce()
  expect(emitFile.mock.calls[0][0].source).toBe(publicLegalHtml(stable))
  expect(publicLegalPage('serve', env)).toBeTruthy()
  for (const desktop of [{ TAURI_ENV_PLATFORM: 'windows' }, { VITE_DESKTOP_CLOUD: '1' }, { VITE_DESKTOP_CLOUD: '0' }]) {
    expect(publicLegalPage('build', { ...env, ...desktop, WORTA_OWNER_PUBLIC_ADDRESS: address })).toBe(false)
  }
})

it('rejects outdated or empty release approvals instead of falling back', () => {
  for (const invalid of ['', '0'.repeat(64), stable + ' ']) {
    expect(() => publicLegalHtml(invalid)).toThrow('does not match')
  }
})

it('requires the separately approved diagnostics release on Desktop and Web', () => {
  const digest = '4392c62cb08506e0829161bb77572d5f27965fb4ae7d66bbbb2a90a93958ed59'
  const page = new JSDOM(publicLegalHtml(digest)).window.document
  expect(page.querySelector('#owner')).not.toBeNull()
  expect(page.querySelector('#privacy')?.textContent).toContain('4.1. Краткие отчёты')
  expect(page.querySelector('#agreement')?.textContent).toContain('отдельного согласия')
  for (const platform of [undefined, 'windows', 'macos']) {
    const env = { VITE_WORTA_ERROR_REPORTS: '1', TAURI_ENV_PLATFORM: platform }
    expect(() => publicLegalPage('build', env)).toThrow('approval')
    expect(() => publicLegalPage('build', { ...env, WORTA_LEGAL_SET_SHA256: stable })).toThrow('approval')
    expect(() => publicLegalPage('build', { ...env, WORTA_LEGAL_SET_SHA256: registration })).toThrow('approval')
    expect(() => publicLegalPage('build', { ...env, WORTA_LEGAL_SET_SHA256: digest })).toThrow('approval')
    expect(() => publicLegalPage('build', { ...env, WORTA_LEGAL_SET_SHA256: choice })).not.toThrow()
    expect(() => publicLegalPage('build', { TAURI_ENV_PLATFORM: platform, WORTA_LEGAL_SET_SHA256: choice })).toThrow('approval')
  }
})
