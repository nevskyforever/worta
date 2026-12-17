import { createPinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { useLocaleStore } from '@/stores/locale'
import { bundledLanguages, bundledLocale } from './bundledContent'
import { awardLabels } from '@/components/game/gameArt'
import { rewardEffects } from '@/components/game/rewardEffects'

describe('Game showcase translations', () => {
  it.each(bundledLanguages())('loads the game catalog and preserves dynamic values in $code', ({ code }) => {
    const locale = useLocaleStore(createPinia())
    locale.language = code
    locale.messages = bundledLocale(code)
    for (const key of [...Object.values(awardLabels), ...new Set(rewardEffects.values())]) {
      const label = locale.messages[key]
      expect(label, key).toBeTruthy()
      if (code === 'ru') expect(label).toBe(key)
      else expect(label).not.toMatch(/[а-яё]/iu)
      expect(label?.match(/\{\w+\}/g)).toEqual(key.match(/\{\w+\}/g))
    }

    for (const effect of rewardEffects.values()) {
      const amount = effect.match(/\+\d+(?:\.\d+)?/)?.[0]
      expect(amount, effect).toBeTruthy()
      expect(locale.translate(effect).replace(',', '.')).toContain(amount)
    }

    expect(locale.translate('Сменить специализацию можно раз в {days} дн. Мастерство сохранится.', { days: 14 })).toContain('14')
    expect(locale.translate('Повторная активация через {hours} ч после использования.', { hours: 24 })).toContain('24')
    for (const key of [
      'Кабинет', 'Реликвии', 'Назад', 'Открыто', 'Выберите книгу или предмет',
      'Повернуть влево', 'Повернуть вправо', 'Исходный ракурс',
      'Приблизить витрину', 'Приблизить книжный шкаф', 'Показать комнату', 'Показать кабинет днём', 'Показать кабинет ночью',
      'Включить лампу', 'Выключить лампу', 'Все рукописи', 'Книжный шкаф',
      'Предыдущие книги', 'Следующие книги', 'При достижении 100% рукопись появится в шкафу.',
      'Книга в шкафу', 'Рабочий стол', 'Открыть рукопись', 'Книга',
      'Трёхмерный вид недоступен. Все предметы доступны в списках.',
    ]) {
      expect(locale.messages[key], key).toBeTruthy()
      if (code !== 'ru') expect(locale.translate(key)).not.toMatch(/[а-яё]/iu)
    }
    for (const key of ['После улучшения', 'Наборы', 'Рукописи', 'В корзине', 'Корзина пуста.', 'Значок награды', 'Подарок', 'Чтение', 'Кубок']) {
      if (code !== 'ru') expect(locale.translate(key)).not.toBe(key)
    }
  })
})
