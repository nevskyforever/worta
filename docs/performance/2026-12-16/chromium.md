# Как повторить замеры worta в Chromium

Для замеров использовались Chromium 151.0.7922.34 из Playwright и зависимости проекта на Mac с Apple M4. Запускайте команды из корня репозитория при наличии разрешения на браузерные тесты. Нужны оба коммита, установленный Chromium и подготовленный `frontend/node_modules`. На этом Mac зависимости можно восстановить с помощью `python3 "$TOOLS/tauri_npm_cache.py" --if-missing frontend`.

Сценарий ниже сравнивает только две версии из отчёта. Он останавливается, если рабочий код отличается от проверенного. Для версии «до» Vite берёт изменённые модули из истории Git. Обе сборки остаются в памяти. Playwright подставляет страницу и модули локально, остальные запросы блокирует. Вход в аккаунт и доступ к рабочей базе не нужны.

```sh
(
set -e
git diff --exit-code --quiet e5fe5ec3 -- frontend/src frontend/package.json frontend/package-lock.json
cd frontend
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'vite'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const files = git('diff', '--name-only', 'edd66ccf', 'e5fe5ec3', '--', 'src')
  .trim().split('\n').filter(name => !name.endsWith('.spec.ts'))
assert.equal(files.length, 8)
const old = new Map(files.map(name => [resolve('..', name), git('show', 'edd66ccf:' + name)]))

// Взять цикл замеров из зафиксированной версии без обвязки Node.js.
const source = git('show', 'e5fe5ec3:frontend/scripts/benchmark-encrypted-sync.mjs')
const start = source.indexOf('  const count = 100')
const end = source.indexOf('  console.log(JSON.stringify(')
assert.ok(start > 0 && end > start)
const loop = source.slice(start, end).replace('Buffer.byteLength(wire)', 'new TextEncoder().encode(wire).byteLength')
const entry = `
import { encryptObjectBytes, decryptObjectBytes, generateAccountMasterKey } from '@/crypto/index.ts'
import { encodeV3NotePush, parseV3Pull } from '@/api/encryptedSyncV3.ts'
import { prepareReplayPage } from '@/platform/web/replayRecords.ts'
const assert = {
  equal(a, b) { if (a !== b) throw Error('mismatch') },
  deepEqual(a, b) { if (a.length !== b.length || a.some((n, i) => n !== b[i])) throw Error('byte mismatch') },
}
export async function measure() {
${loop}
  return { wireBytes, ms, medians }
}
`
const code = {}
for (const version of ['before', 'after']) {
  const used = new Set()
  const out = await build({
    configFile: false, publicDir: false, logLevel: 'error', resolve: { alias: { '@': resolve('src') } },
    plugins: [{
      name: 'fixture', enforce: 'pre',
      resolveId(id) { if (id.endsWith('bench-root')) return '\0bench-root' },
      load(id) {
        if (id === '\0bench-root') return entry
        if (version === 'before' && old.has(id)) {
          used.add(id)
          return old.get(id)
        }
      },
    }],
    build: {
      write: false, target: 'es2022', minify: true,
      lib: { entry: 'bench-root', formats: ['es'], fileName: 'bench' },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const chunks = out[0].output.filter(item => item.type === 'chunk')
  assert.equal(chunks.length, 1)
  if (version === 'before') assert.equal(used.size, 8)
  code[version] = chunks[0].code
}

const browser = await chromium.launch({ headless: true })
const series = []
try {
  for (const version of ['before', 'after', 'after', 'before', 'before', 'after']) {
    const page = await browser.newPage()
    try {
      await page.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.origin !== 'http://127.0.0.1:5187') return route.abort()
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
        if (url.pathname === '/bench.js') {
          return route.fulfill({ contentType: 'application/javascript', body: code[version] })
        }
        return route.abort()
      })
      await page.goto('http://127.0.0.1:5187/')
      const { wireBytes, ms } = await page.evaluate(async () => {
        if (!Uint8Array.fromBase64 || !Uint8Array.prototype.toBase64) throw Error('native Base64 required')
        return (await import('/bench.js')).measure()
      })
      assert.equal(wireBytes, 1406976)
      series.push({ version, wireBytes, ms })
    } finally {
      await page.close()
    }
  }
  console.log(JSON.stringify({ chromium: browser.version(), series }))
} finally {
  await browser.close()
}
JS
)
```

## Как читать результаты

В поле `series` находятся шесть серий. В каждой записано по 15 значений времени в миллисекундах после трёх прогревов. Для каждой строки графика считайте отдельно медиану 45 значений до и 45 после. Для составных операций складывайте значения с одинаковым номером внутри одной серии до расчёта медианы.

| Строка графика | Поля в `ms` |
|---|---|
| Подготовка к отправке | `encrypt` + `push` |
| Обработка ответа | `pull` + `decrypt` |
| Только шифрование | `seal1000` |
| Только расшифровка | `open1000` |
| Проверка истории | `replay` |

Процент изменения времени равен `100 × (после − до) / до`. Небольшие различия между запусками ожидаемы. Дополнительный раздел `checks` в [исходных результатах](chromium.json) относится к отдельным проверкам совместимости и отказам при повреждении данных. Они не входят в замеры.

## Как повторить проверки с IndexedDB и PostgreSQL

Следующие команды запускают два набора Vitest с браузерными проверками, затем серверные тесты с изолированной PostgreSQL 16 в Docker. На старом рабочем дереве нужно запускать весь серверный набор через управляемый кэш, поскольку часть тестов вызывает Cargo из Python. Предварительная сборка исключает время компиляции из лимита первого вызова Rust.

```sh
df -h . /Volumes/Files
python3 "$TOOLS/build_cache.py" report
(cd frontend && WORTA_CONFLICT_CHROMIUM=1 WORTA_CONTENT_CHROMIUM=1 ./node_modules/.bin/vitest run src/platform/web/replayOrderedContent.spec.ts src/platform/web/replayContentUpdate.spec.ts --maxWorkers=1)
python3 "$TOOLS/build_cache.py" run -- bash -ec 'cargo test --locked --manifest-path frontend/src-tauri/Cargo.toml --no-run c15_headless_native_bridge && bash scripts/maintenance/local_acceptance.sh backend'
```
