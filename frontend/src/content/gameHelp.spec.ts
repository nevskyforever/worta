import { describe, expect, it } from 'vitest'

import { writingPerfumes } from '@/cloud/perfumes'
import type { HelpSection } from '@/types/content'
import { bundledHelp, bundledLanguages, bundledLocale } from './bundledContent'

function flatten(sections: HelpSection[]): HelpSection[] {
  return sections.flatMap(section => [section, ...flatten(section.children)])
}

function article(sections: HelpSection[], key: string) {
  const section = sections.find(item => item.key === key)
  if (!section) throw new Error('Missing help section ' + key)
  return new DOMParser().parseFromString(section.content, 'text/html').body
}

describe('Desktop game help', () => {
  it.each(bundledLanguages())('describes the current controls in $code and preserves game rules', ({ code }) => {
    const result = flatten(bundledHelp(code))
    const labels = bundledLocale(code)
    const keys = ['character_skills', 'shop_inventory', 'cabinet', 'specializations', 'streaks']
    for (const key of keys) {
      const updated = article(result, key)
      expect(updated.querySelector('h2')?.textContent).toBeTruthy()
      expect(updated.textContent, key).not.toMatch(/\bweb\b/iu)
      if (code !== 'ru') expect(updated.textContent, key).not.toMatch(/[а-яё]/iu)
    }

    const shop = article(result, 'shop_inventory')
    expect(shop.querySelector('p')?.textContent).toContain(labels['Магазин'])
    expect(shop.textContent).toContain(labels['Разыграть'])
    expect(shop.textContent).toMatch(/75\s*%/)
    expect(shop.textContent).toContain('Shift')
    expect(shop.textContent?.toLowerCase()).toContain(code === 'ru' ? 'кубка' : labels['Кубок']!.toLowerCase())
    expect(shop.querySelectorAll('li')).toHaveLength(6)
    const paragraphs = Array.from(shop.querySelectorAll('p'), p => p.textContent ?? '')
    const perfume = paragraphs[2]
    expect(perfume).toMatch(new RegExp(`\\b${writingPerfumes.size}\\b`))
    expect(perfume?.replaceAll(',', '.').match(/\+\d+\.\d+/g)).toEqual(['+0.20', '+0.50', '+1.00', '+1.70'])

    const skills = article(result, 'character_skills')
    expect(skills.textContent).toContain(labels['Обзор'])
    expect(skills.textContent).toContain(labels['Подробные коэффициенты'])
    expect(article(result, 'cabinet').querySelector('p')?.textContent).toContain(labels['Кабинет'])
    const cabinet = article(result, 'cabinet')
    for (const key of ['Кабинет', 'Приблизить витрину', 'Приблизить книжный шкаф', 'Все рукописи']) {
      expect(cabinet.textContent).toContain(labels[key])
    }
    expect(cabinet.textContent).toMatch(/\b8\b.*\b16\b/)
    expect(cabinet.textContent).toContain('3D')
    expect(cabinet.textContent).toContain('20:00')
    expect(cabinet.textContent).toContain('07:00')
    expect(cabinet.querySelectorAll('li')).toHaveLength(8)
    expect(Array.from(cabinet.querySelectorAll('p')).some(p => /100\s*%/.test(p.textContent ?? ''))).toBe(true)
    expect(article(result, 'specializations').textContent).toContain(labels['Обзор'])
  })
})
