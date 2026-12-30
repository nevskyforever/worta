import { describe, expect, it, vi } from 'vitest'

import { bundledAgreement, bundledHelp, bundledLanguages } from './bundledContent'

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

  it('only offers the updated agreement when reporting has been enabled in the build', async () => {
    vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
    try {
      const english = await bundledAgreement('en')
      for (const { code } of bundledLanguages()) {
        const current = await bundledAgreement(code)
        expect(current.id).toBe('worta-desktop-2026-12-30.1')
        expect(current.language).toBe(code)
        expect(current.html).toContain(code === 'ru' ? 'Краткие отчёты об ошибках' : 'Brief error reports')
        if (code !== 'ru') expect(current.html).toBe(english.html)
      }
    } finally { vi.unstubAllEnvs() }
  })
})

it('only changes the Vue diagnostics introduction in enabled builds for all six languages', async () => {
  try {
    for (const { code } of bundledLanguages()) {
      const help = async () => (await bundledHelp(code)).find(item => item.key === 'application_diagnostics')!.content
      vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
      const original = await help()
      vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '1')
      const enabled = await help()
      expect(enabled).not.toBe(original)
      expect(enabled).toContain(original.slice(original.indexOf('<ol>')))
      expect(enabled).not.toContain('Автоматической отправки нет.')
      vi.stubEnv('VITE_WORTA_ERROR_REPORTS', '0')
      expect(await help()).toBe(original)
    }
  } finally { vi.unstubAllEnvs() }
})
