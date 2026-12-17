import items from '@/assets/game/items.webp'
import goods from '@/assets/game/goods.webp'
import perfumeArt from '@/assets/game/perfumes.webp'
import perfumeArt2 from '@/assets/game/perfumes-2.webp'
import perfumes from '@/cloud/perfumes.json'
import potions from '@/assets/game/potions.webp'
import collection from '@/assets/game/collection.webp'
import character from '@/assets/game/character.webp'
import treats from '@/assets/game/treats.webp'
import leisure from '@/assets/game/leisure.webp'
import badges from '@/assets/game/badges.webp'
import milestones from '@/assets/game/milestones.webp'
import streak from '@/assets/game/streak.webp'

// Coordinates are measured in the original illustration sheets. The browser only
// requests the sheets used by visible elements, also in the offline Desktop app.
type Sprite = {
  backgroundImage: string
  backgroundSize: string
  backgroundPosition: string
  '--art-tint': string
}
const sprites = new Map<string, Sprite>()
const tints = ['#76acf4', '#f7be4a', '#67d6d3', '#ae9bef']
function register(icon: string, url: string, x: number, y: number, size: number,
  width = 1254, height = width) {
  const tint = /health|cherry|perfume-0|dessert/.test(icon) ? '#f38794'
    : /coin|inspiration|streak|medal|lamp/.test(icon) ? '#f7be4a'
      : tints[Math.round(x + y) % tints.length]!
  sprites.set(icon, {
    backgroundImage: 'url(' + url + ')',
    backgroundSize: width / size * 100 + '% ' + height / size * 100 + '%',
    backgroundPosition: (x - size / 2) / (width - size) * 100 + '% ' +
      (y - size / 2) / (height - size) * 100 + '%',
    '--art-tint': tint,
  })
}

function sheet(url: string, names: string[], columns = [159, 469, 782, 1091],
  rows = [166, 476, 780, 1091], size = 300) {
  names.forEach((name, i) => {
    if (name) register(name, url, columns[i % columns.length]!, rows[Math.floor(i / columns.length)]!, size)
  })
}

const itemKeys = ['Чернильница потока', 'Компас рукописи', 'Учебник мастерства', 'Заморозка',
  'Жетон новой цели', 'Нить ритуала', 'Медаль качества', 'Лотерейный билет',
  'Зелье вдохновения', 'Искра вдохновения', 'Большое зелье вдохновения', 'Эликсир вдохновения']
const itemIcons = ['ink','compass','book','freeze','target','thread','medal','ticket',
  'potion-inspiration','spark','potion-wings','elixir']
const itemCells = [
  [213,195,346], [533,201,345], [886,214,334], [1250,195,342],
  [190,542,324], [557,555,322], [892,550,324], [1252,545,352],
  [184,897,356], [544,896,350], [893,895,356], [1253,896,356],
] as const
itemCells.forEach(([x,y,d], i) => register(itemIcons[i]!, items, x, y, d, 1448, 1086))

export const awardLabels = {
  'cup': 'Кубок',
  'gift': 'Подарок',
  'dessert': 'Десерт',
  'coffee': 'Кофе',
  'cinema': 'Кино',
  'backpack': 'Прогулка',
  'sushi': 'Суши',
  'pizza': 'Пицца',
  'ice-cream': 'Мороженое',
  'chocolate': 'Шоколад',
  'tea': 'Чай',
  'croissant': 'Круассан',
  'juice': 'Лимонад',
  'armchair': 'Отдых',
  'music': 'Музыка',
  'games': 'Видеоигры',
  'camera': 'Фотография',
  'guitar': 'Гитара',
  'theater': 'Театр',
  'art': 'Рисование',
  'dice': 'Настольные игры',
  'bath': 'Ванна',
  'camping': 'Поход',
  'scooter': 'Поездка',
  'beach': 'Пляж',
  'flight': 'Полёт',
  'travel': 'Путешествие',
  'flowers': 'Цветы',
  'running': 'Бег',
  'yoga': 'Йога',
  'sleep': 'Сон',
  'shopping': 'Покупки',
  'books': 'Чтение',
} as const
export const awardIcons = Object.keys(awardLabels) as Array<keyof typeof awardLabels>
sheet(treats, ['gift', 'sushi', 'pizza', 'ice-cream', 'chocolate', 'tea', 'croissant', 'juice',
  'armchair', 'music', 'games', 'camera', 'guitar', 'theater', 'art', 'dice'],
  [170, 474, 780, 1084], [176, 473, 772, 1076])
sheet(leisure, ['bath', 'camping', 'scooter', 'beach', 'flight', 'travel', 'flowers', 'running',
  'yoga', 'sleep', 'shopping', 'books', 'crown', 'diamond-pen', 'cup', 'key'],
  [172, 475, 778, 1091], [184, 486, 778, 1084])
sheet(character, ['skill-0','skill-1','skill-2','spec-0','spec-1','spec-2','spec-3','spec-4',
  'level','coins','health','streak','inspiration','typewriter','shield','lightning'])
sheet(collection, ['relic-0','relic-1','relic-2','relic-3','relic-4','relic-5','relic-6','relic-7',
  'dessert', 'coffee', 'cinema', 'backpack', 'care','discipline','bank','collector'])
sheet(goods, ['health-small','health-large','','','perfume-0','perfume-1','perfume-2','chest',
  'machine','laptop','scroll','amulet','','','resurrection','quill'])
sheet(streak, ['streak-moon','streak-fire','streak-rocket','streak-wait','streak-frozen','streak-cup',
  'streak-broken','streak-restart'], [227,626,1028], [228,627,1028], 383)

const itemMap = new Map<string,string>([
  ['Микро зелье здоровья','health-micro'], ['Малое зелье здоровья','health-small'],
  ['Среднее зелье здоровья','health-medium'], ['Большое зелье здоровья','health-large'],
  ['Зелье воскрешения','resurrection'], ['Печатная машинка Хемингуэя','typewriter'],
  ['Ноутбук Роалинг','laptop'], ['Литературный раб','scroll'], ['Амулет восстановления','amulet'],
  ['First Cherry','perfume-0'], ['My Dance','perfume-1'], ['Marocco&Bejuin','perfume-2'],
  ['Корона Первой Эпохи','crown'], ['Перо Миллионера','diamond-pen'],
  ['Знак заботы о здоровье','care'], ['Знак дисциплины','discipline'],
  ['Банковский жетон','bank'], ['Знак коллекционера','collector'],
])
itemKeys.forEach((key,i) => itemMap.set(key, itemIcons[i]!))
// A bottle keeps its illustration when the shop order changes.
perfumes.forEach(({ key, sprite: i }) => {
  const [url, index, columns, rows] = i < 16
    ? [perfumeArt, i, 4, 4] as const
    : [perfumeArt2, i - 16, 5, 2] as const
  const icon = 'perfume-' + (i + 3)
  register(icon, url, (index % columns + 0.5) * 300, (Math.floor(index / columns) + 0.5) * 300,
    300, columns * 300, rows * 300)
  itemMap.set(key, icon)
})
const timed = [
  'Часовое зелье познания', 'Часовое зелье доходности',
  'Часовое зелье просвещения', 'Часовое зелье супердоходности',
  'Суточное зелье познания', 'Суточное зелье доходности',
  'Суточное зелье просвещения', 'Суточное зелье супердоходности',
  'Недельное зелье познания', 'Недельное зелье доходности',
  'Недельное зелье просвещения', 'Недельное зелье супердоходности',
]
sheet(potions, ['health-micro','health-medium','','', ...timed], undefined, [177,483,784,1093])
timed.forEach(key => itemMap.set(key,key))

const signs = [
  'Знак недельной практики', 'Знак быстрого финала', 'Знак теплого стрика',
  'Знак чистого финиша', 'Знак двух недель', 'Знак без льда',
  'Знак глубоких дней', 'Знак трех финалов', 'Знак большой формы',
  'Знак марафонца', 'Знак двух линий', 'Знак зала славы',
  'Знак трех фронтов', 'Знак короткой победы', 'Знак пяти сильных дней',
  'Знак дневника рукописи', 'Знак серьезного вклада', 'Знак умного вклада',
  'Знак пяти завершений', 'Знак ста тысяч', 'Знак семи рукописей',
  'Знак полутора месяцев', 'Знак месяца без льда', 'Знак десяти дней',
  'Знак четверти миллиона', 'Знак недели мастера', 'Знак половины миллиона',
  'Знак пятнадцати завершений', 'Знак завершённого романа', 'Знак легенды мастерства',
  'Знак глобальной недели', 'Знак глобальных двух недель', 'Знак глобальной привычки',
  'Знак глобального месяца', 'Знак чистого глобального месяца', 'Знак глобального сезона',
  'Знак глобального квартала', 'Знак глобального полугодия', 'Знак глобального года',
]
sheet(badges, signs.slice(0,20), [141,382,623,865,1107], [191,475,760,1045], 240)
sheet(milestones, [...signs.slice(20),'unknown'], [137,382,625,869,1114], [194,478,762,1047], 242)
signs.forEach(key => itemMap.set(key,key))

export function gameSprite(icon: string) {
  return sprites.get(icon) ?? sprites.get('unknown')!
}

// Only use this for translated, built-in display strings. Never rewrite a
// player's reward name, a stored key, or a request to the game engine.
export function gameLabel(label: string): string {
  return label.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '')
}

export function itemIcon(key: string) {
  return itemMap.get(gameLabel(key)) ?? 'unknown'
}

const specialties = new Map(['marathoner','ritualist','finisher','explorer','editor',
  'Марафонец','Ритуалист','Финишер','Исследователь','Редактор'].map((key,i) => [key, 'spec-' + i % 5]))
export function specializationIcon(key: string) {
  return specialties.get(gameLabel(key)) ?? 'unknown'
}
