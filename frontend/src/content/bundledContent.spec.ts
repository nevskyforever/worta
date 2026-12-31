import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { consentCopy } from '@/diagnostics/consentCopy'
import { compatibilityWarning } from './syncCompatibility'
import { bundledAgreement, bundledHelp, bundledLanguages, bundledLocale, diagnosticsAgreementId } from './bundledContent'

beforeEach(() => {
  vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
})
afterEach(() => { vi.unstubAllEnvs() })

describe('local desktop agreement', () => {
  it('keeps cloud choices separate and uses one English text for every non-Russian locale', async () => {
    const ru = await bundledAgreement('ru')
    const en = await bundledAgreement('en')
    expect(ru.html).toContain('не подключает синхронизацию')
    expect(en.html).toContain('does not create an account')
    expect(ru.html).toContain('не оформляете подписку')
    expect(en.html).toContain('does not start a subscription')
    for (const { code } of bundledLanguages()) {
      const current = await bundledAgreement(code)
      expect(current.id).toBe('worta-desktop-2026-12-20.2')
      expect(current.html).not.toMatch(/Краткие отчёты об ошибках|Brief error reports/)
      expect(current.language).toBe(code)
      expect(current.html).toBe(code === 'ru' ? ru.html : en.html)
      expect(current.html).toContain('contact@worta.ru')
      expect(current.html).toContain('GPLv3')
      expect(current.html).not.toMatch(/<script|nfprogress|app@nfpr/i)
    }
  })

  it('only offers the separate reporting choice under the new revision in enabled builds', async () => {
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
    const ru = await bundledAgreement('ru')
    const en = await bundledAgreement('en')
    expect(diagnosticsAgreementId).toBe('worta-desktop-2026-12-30.4')
    expect(ru.html).toContain('Принятие соглашения не включает отправку отчётов')
    expect(ru.html).toContain('По умолчанию она выключена')
    expect(en.html).toContain('Accepting this agreement does not enable reporting')
    expect(en.html).toContain('Reporting is off by default')
    for (const { code } of bundledLanguages()) {
      const current = await bundledAgreement(code)
      const copy = consentCopy[code === 'ru' ? 'ru' : 'en']
      expect(current.id).toBe(diagnosticsAgreementId)
      expect(current.language).toBe(code)
      expect(current.html).toBe(code === 'ru' ? ru.html : en.html)
      expect(current.html).toContain(copy.title)
      expect(current.html).toContain(copy.grant)
      expect(current.html).toContain(copy.withdraw)
      expect(current.html).toContain('2026-12-30.4')
      expect(current.html).toContain('GPLv3')
      expect(current.html).toContain('contact@worta.ru')
      expect(current.html).toContain('IP')
      expect(current.html).toContain(code === 'ru' ? 'до 30 дней' : 'up to 30 days')
    }
  })
})

it('explains the opt-in and withdrawal in all six languages and preserves manual log instructions', async () => {
  for (const { code } of bundledLanguages()) {
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
    const original = await bundledHelp(code)
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
    const updated = await bundledHelp(code)
    const copy = consentCopy[code]
    const guide = updated.find(section => section.key === 'application_diagnostics')!.content
    const manual = original.find(section => section.key === 'application_diagnostics')!.content
    expect(guide).toContain(copy.grant)
    expect(guide).toContain(copy.review)
    expect(guide).toContain(copy.withdraw)
    expect(guide).toContain(manual.slice(manual.indexOf('<ol>')))
    expect(guide).not.toContain('Автоматической отправки нет.')
    expect(updated.filter(section => section.key !== 'application_diagnostics'))
      .toEqual(original.filter(section => section.key !== 'application_diagnostics'))
    expect(copy.handling).toContain('IP')
    expect(copy.handling).toContain('30')
    expect(copy.handling).toContain('contact@worta.ru')
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
    expect(await bundledHelp(code)).toEqual(original)
  }
})

it('renders compatibility guidance and all withheld groups in every supported language', async () => {
  const versions = new Set<string>()
  for (const { code } of bundledLanguages()) {
    const catalog = await bundledLocale(code)
    const translate = (source: string, values?: Record<string, string>) =>
      catalog[source]!.replace('{groups}', values?.groups ?? '')
    const warning = compatibilityWarning(translate, ['activity', 'note', 'map', 'document'])
    const complete = compatibilityWarning(translate, [])
    const help = (await bundledHelp(code)).find(item => item.key === 'cloud_sync_compatibility')!
    expect(warning).not.toContain('{groups}')
    expect(warning).toContain('worta')
    expect(complete).toContain('worta')
    expect(help.content).toContain('worta')
    if (code !== 'ru') expect(warning + complete + help.content).not.toMatch(/[а-яё]/i)
    versions.add(warning)
  }
  expect(versions.size).toBe(6)
})
