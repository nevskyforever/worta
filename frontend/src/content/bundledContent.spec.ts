import { describe, expect, it } from 'vitest'

import { bundledAgreement, bundledLanguages } from './bundledContent'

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
      expect(current.language).toBe(code)
      expect(current.html).toBe(code === 'ru' ? ru.html : en.html)
      expect(current.html).toContain('contact@worta.ru')
      expect(current.html).toContain('GPLv3')
      expect(current.html).not.toMatch(/<script|nfprogress|app@nfpr/i)
    }
  })
})
