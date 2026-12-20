import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const [origin, backend, profile] = process.argv.slice(2)
for (const url of [origin, backend]) assert.equal(new URL(url).hostname, '127.0.0.1')
const fixture = JSON.parse(readFileSync(0, 'utf8'))
const { expected, scenario } = fixture
const context = await chromium.launchPersistentContext(profile, { headless: true, locale: 'ru-RU' })
const requests = []
try {
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const target = backend + url.pathname + url.search
    const body = request.postData() ?? ''
    if (body.includes('C21-SYNTH-')) throw new Error('Unencrypted note in browser request')
    if (url.pathname.endsWith('/workspace/push')) {
      requests.push(createHash('sha256').update(body).digest('hex'))
      if (!expected) {
        if (scenario === 'after' || scenario === 'delete') assert.equal((await route.fetch({ url: target })).status(), 200)
        return route.abort('connectionreset')
      }
    }
    return route.continue({ url: target })
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20000)
  if (!expected) {
    await page.goto(origin + '/scripts/browser-cloud-account-harness.html')
    await page.evaluate(async ({ amk: raw, username, password, unlock }) => {
      const crypto = await import('/src/crypto/index.ts')
      const { encodeBase64Url } = await import('/src/api/base64url.ts')
      const { accountCryptoApi } = await import('/src/api/accountCrypto.ts')
      const auth = await (await fetch('/api/v1/auth/login', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })).json()
      const amk = Uint8Array.from(raw), recovery = await crypto.generateRecoveryKey()
      const encode = item => ({ ...item, nonce: encodeBase64Url(item.nonce), ciphertext: encodeBase64Url(item.ciphertext) })
      try {
        const wrapped = await crypto.wrapAmkWithPassphrase(amk, unlock)
        await accountCryptoApi.provision(auth.access_token, {
          password: { ...encode(wrapped), kdf: { ...wrapped.kdf, salt: encodeBase64Url(wrapped.kdf.salt) } },
          recovery: encode(await crypto.wrapAmkWithRecoveryKey(amk, recovery)),
        })
      } finally { amk.fill(0); recovery.fill(0) }
    }, fixture)
  }
  await page.goto(origin + '/login')
  await page.locator('input[autocomplete=username]').fill(fixture.username)
  await page.locator('input[autocomplete=current-password]').fill(fixture.password)
  const submit = page.locator('.browser-cloud-account__inputs button[type=submit]')
  await submit.click()
  await page.locator('.browser-cloud-account__inputs input[type=password][autocomplete=off]').fill(fixture.unlock)
  await submit.click()
  await page.waitForURL(/\/cloud/)
  await page.locator('a[href*="section=notes"],button[aria-label="Заметки"],[title="Заметки"]').first().click()
  await page.locator('.resource-tile button').first().click()
  const editor = page.locator('.note-form .note-content-editor[contenteditable=true]')
  const edit = page.locator('.note-card__header button').first()
  if (!expected) {
    if (scenario === 'delete') {
      page.once('dialog', dialog => dialog.accept())
      await page.getByRole('button', { name: 'Удалить заметку', exact: true }).click()
      await page.locator('.workspace-error[role=alert]').waitFor()
    } else {
      await edit.click()
      assert.equal(await editor.innerText(), 'C21-SYNTH-ORIGINAL')
      await editor.fill('C21-SYNTH-EDIT')
      await page.locator('.note-form button[type=submit]').click()
      await page.locator('.note-form__error[role=alert]').waitFor()
    }
    assert.equal(requests.length, 1)
    console.log(JSON.stringify({ digest: requests[0] }))
  } else {
    const notice = page.getByTestId('pending-note')
    await notice.waitFor()
    assert.match(await notice.innerText(), scenario === 'delete' ? /удаление заметки/ : /C21-SYNTH-EDIT/)
    assert.equal(requests.length, 0)
    const concurrent = scenario === 'concurrent'
    if (concurrent) {
      assert.equal(await notice.getByTestId('retry-note').count(), 0)
      await notice.getByText('Оставить версию с сервера').click()
      await notice.getByText('Удалить правку', { exact: true }).click()
    } else {
      if (scenario === 'after') assert.equal(await notice.locator('button').count(), 1)
      await notice.getByTestId('retry-note').click()
    }
    await notice.waitFor({ state: 'detached' })
    if (scenario === 'delete') {
      await page.getByText('Заметок пока нет', { exact: true }).first().waitFor()
      assert.equal(await edit.count(), 0)
    } else {
      await edit.click()
      assert.equal(await editor.innerText(), concurrent ? 'C21-SYNTH-PEER' : 'C21-SYNTH-EDIT')
    }
    assert.deepEqual(requests, concurrent ? [] : [expected])
    console.log(JSON.stringify({ completed: true }))
  }
} finally { await context.close() }
