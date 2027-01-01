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

describe('Game help on desktop and web', () => {
  it.each(bundledLanguages())('explains activity and project search using the $code interface labels', async ({ code }) => {
    const result = flatten(await bundledHelp(code))
    const labels = await bundledLocale(code)
    const activity = article(result, 'statistics_share').textContent
    for (const key of ['Написано сегодня', 'Писательская активность', 'Изменение объёма', 'Всего изменений',
      'Проекты и этапы', 'За период', 'За день']) {
      expect(activity).toContain(labels[key])
    }
    expect(activity).toMatch(/\b7\b.*\b30\b/)
    expect(article(result, 'project_list').textContent).toContain(labels['Поиск по проектам и этапам'])
    for (const key of ['Период', '7 дней', '30 дней', 'Активных дней', 'Активность по дням', 'Добавлено', 'Удалено',
      'Редактура', 'Символы', 'Пока нет записей за этот период.', 'В этот день нет записей.',
      'Объём редактуры указан без учёта прироста и сокращений.', 'Подробная статистика недоступна.',
      'Здесь появятся тексты проектов и этапов после первого открытия редактора.', 'Проект или этап', 'Выберите этап',
      'Этап', 'Удалённый этап', 'Удалённый проект', 'Синхронизировано проектов — {projects}, этапов — {stages}.']) {
      expect(labels[key], key).toBeTruthy()
      if (code !== 'ru') expect(labels[key], key).not.toMatch(/[а-яё]/iu)
    }
  })

  it.each(bundledLanguages())('describes the current controls in $code and preserves game rules', async ({ code }) => {
    const result = flatten(await bundledHelp(code))
    const labels = await bundledLocale(code)
    const keys = ['character_skills', 'shop_inventory', 'web_game_shop', 'cloud_game_sync', 'cabinet',
      'specializations', 'streaks', 'settings', 'deadlines', 'progress_records', 'synchronization', 'statistics_share',
      'projects', 'project_list', 'mind_maps']
    for (const key of keys) {
      const updated = article(result, key)
      expect(updated.querySelector('h2')?.textContent).toBeTruthy()
      if (code !== 'ru') expect(updated.textContent, key).not.toMatch(/[а-яё]/iu)
    }

    expect(article(result, 'streaks').textContent).toContain('14')
    for (const key of ['Рост стрика по дням', 'Бонус за старт сегодня', 'Бонус за продление сегодня',
      'С учётом эффектов на момент открытия', 'Итого', 'Базовая награда', 'Вклад эффектов',
      'Предварительный расчёт. Начисление зависит от синхронизации стрика.', 'Не удалось обновить статистику стрика.',
      'День засчитан', 'Начните или продлите стрик хотя бы в одном проекте или этапе.',
      'Начать отслеживать серии', 'Условие продления стрика', 'Ежедневная активность', 'Выполнение дневной цели',
      'Поиск по проектам и этапам', 'Писательская активность', 'Активность по дням', 'Активных дней',
      'Всего изменений', 'Изменение объёма', 'Проекты и этапы', 'За день', 'За период', '7 дней', '30 дней',
      'Подробная статистика недоступна.', 'Пока нет записей за этот период.', 'В этот день нет записей.',
      'Объём редактуры указан без учёта прироста и сокращений.', 'Добавлено', 'Редактура', 'Удалено',
      'Минимум символов за день', 'Активность сегодня', 'Записать редактуру', 'Отредактировано символов',
      'Получен бонус {0} монет и {1} оп. за выполнение дневной цели.']) {
      expect(labels[key]).toBeTruthy()
      if (code !== 'ru') expect(labels[key]).not.toMatch(/[а-яё]/iu)
    }
    const shop = article(result, 'shop_inventory')
    const webShop = article(result, 'web_game_shop')
    const paragraphs = Array.from(shop.querySelectorAll('p'), p => p.textContent ?? '')
    expect(paragraphs[0]).toContain(labels['Все'])
    expect(paragraphs[1]).toContain(labels['Магазин'])
    expect(article(result, 'cabinet').querySelector('h2')?.textContent).toContain(labels['Кабинет'])
    expect(shop.textContent).toContain(labels['Разыграть'])
    expect(shop.textContent).toMatch(/75\s*%/)
    expect(shop.textContent).toContain('Shift')
    expect(shop.textContent?.toLowerCase()).toContain(code === 'ru' ? 'кубка' : labels['Кубок']!.toLowerCase())
    expect(shop.querySelectorAll('li')).toHaveLength(6)
    const perfume = paragraphs[3]
    expect(perfume).toMatch(new RegExp(`\\b${writingPerfumes.size}\\b`))
    expect(perfume?.replaceAll(',', '.').match(/\+\d+\.\d+/g)).toEqual(['+0.20', '+0.50', '+1.00', '+1.70'])
    const webParagraphs = Array.from(webShop.querySelectorAll('p'), p => p.textContent ?? '')
    expect(webParagraphs.slice(0, 4)).toEqual(paragraphs.slice(0, 4))
    expect(webParagraphs.slice(4)).toEqual([
      expect.stringMatching(/25\s*%.*100\s*%/),
      expect.stringContaining('Desktop'),
    ])

    const skills = article(result, 'character_skills')
    expect(skills.textContent).toContain(labels['Обзор'])
    expect(skills.textContent).toContain(labels['Подробные коэффициенты'])
    const sync = article(result, 'cloud_game_sync')
    const debt = { ru: 'погасят долг', en: 'pay down the debt', es: 'reducen la deuda',
      de: 'gleichen die Schulden aus', fr: 'réduisent la dette', pt_BR: 'reduzem a dívida' }
    expect(sync.textContent).toContain(debt[code as keyof typeof debt])
    expect(sync.textContent).toContain('+')
    expect(sync.textContent).toContain(labels['Навыки'])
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
