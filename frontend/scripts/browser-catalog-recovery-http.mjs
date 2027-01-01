import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, preview } from 'vite'
import { chromium, webkit } from '@playwright/test'

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'))
const backend = process.argv[3]
const profile = process.argv[4]
const pageErrors = []
const reportPageError = error => pageErrors.push(error.name)
let vite, context
try {
  // Fixtures with a native AMK import the provisioning helpers from source.
  const options = { proxy: { '/api': backend }, host: '127.0.0.1', port: 0, strictPort: true }
  if (fixture.webCreate) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-keyout', profile + '.key', '-out', profile + '.crt'], { stdio: 'ignore' })
    options.https = { key: await readFile(profile + '.key'), cert: await readFile(profile + '.crt') }
  }
  if (process.env.WORTA_TEST_DIST === '1' && !fixture.amk) {
    const outDir = process.env.WORTA_TEST_DIST_DIR || 'dist'
    vite = await preview({ logLevel: 'error', build: { outDir }, preview: options })
  } else {
    // Other test workers may refresh generated assets during a long scenario.
    // Only explicit navigations should restart the browser's in-memory session.
    vite = await createServer({ logLevel: 'error', server: { ...options, hmr: false, watch: null } })
    await vite.listen()
  }
  const origin = `http${options.https ? "s" : ""}://127.0.0.1:${vite.httpServer.address().port}`
  const browser = process.env.WORTA_TEST_BROWSER === 'webkit' ? webkit : chromium
  const launch = async (profilePath, viewport = { width: 1920, height: 980 }) => {
    context = await browser.launchPersistentContext(profilePath, { headless: true, viewport, ignoreHTTPSErrors: !!options.https })
    const page = context.pages()[0] ?? await context.newPage()
    page.on('pageerror', reportPageError)
    // Let Vite finish compiling the first page before applying the shorter
    // interaction timeout, especially when starting from a native fixture.
    await page.goto(origin)
    await page.waitForURL('**/login')
    page.setDefaultTimeout(10000)
    return page
  }

  let page = await launch(profile)
  if (fixture.amk) await page.evaluate(async raw => {
    const crypto = await import('/src/crypto/index.ts')
    const { encodeBase64Url } = await import('/src/api/base64url.ts')
    const { accountCryptoApi } = await import('/src/api/accountCrypto.ts')
    const auth = await (await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Arthur', password: 'correct horse battery staple' }) })).json()
    const amk = Uint8Array.from(raw), recovery = await crypto.generateRecoveryKey()
    try {
      const password = await crypto.wrapAmkWithPassphrase(amk, 'test-encryption-password')
      const wrapped = await crypto.wrapAmkWithRecoveryKey(amk, recovery)
      await accountCryptoApi.provision(auth.access_token, {
        password: { ...password, kdf: { ...password.kdf, salt: encodeBase64Url(password.kdf.salt) }, nonce: encodeBase64Url(password.nonce), ciphertext: encodeBase64Url(password.ciphertext) },
        recovery: { ...wrapped, nonce: encodeBase64Url(wrapped.nonce), ciphertext: encodeBase64Url(wrapped.ciphertext) },
      })
    } finally { amk.fill(0); recovery.fill(0) }
  }, fixture.amk)

  const capture = async name => {
    if (process.env.WORTA_TEST_SCREENSHOTS) {
      await page.locator('.state-panel[aria-busy="true"]').waitFor({ state: 'detached' })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      await page.screenshot({ path: `${process.env.WORTA_TEST_SCREENSHOTS}/${name}.png`, animations: 'disabled', mask: [page.locator('textarea[readonly], .cloud-sync-card__recovery-key')] })
    }
  }

  const unlock = async (pageToUse, provision = false) => {
    const card = pageToUse.locator('[data-testid="browser-cloud-account"]')
    const brand = pageToUse.locator('.web-account h1')
    await brand.waitFor()
    assert.ok(await brand.evaluate(el => getComputedStyle(el, '::before').backgroundImage.includes('icon-192.webp')))
    assert.equal(await card.locator('form').evaluate(el => getComputedStyle(el).display), 'grid')
    assert.ok(await card.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth + 1))
    if (provision) { await card.getByRole('checkbox').check(); await capture('login') }
    await card.locator('input[autocomplete="username"]').fill('Arthur')
    await card.locator('input[autocomplete="current-password"]').fill('correct horse battery staple')
    await card.locator('form button[type="submit"]').click()
    await card.locator('[data-status="authenticated"]').waitFor()
    if (provision) {
      for (const input of await card.locator('input[autocomplete="new-password"]').all()) {
        await input.fill('test-encryption-password')
      }
      await card.locator('form button[type="submit"]').click()
      const recovery = card.locator('.cloud-sync-card__recovery')
      await recovery.waitFor()
      await capture('recovery-confirmation')
      assert.equal(await card.locator('input[autocomplete="off"]').count(), 0)
      assert.ok(await recovery.locator('output').evaluate(el => el.textContent.trim().length > 32))
      await recovery.locator('button').click()
      await recovery.waitFor({state:'detached'})
      await card.getByRole('checkbox').check()
      assert.ok(await card.locator('input[autocomplete="off"]').evaluate(el =>
        Math.abs(el.getBoundingClientRect().x + el.offsetWidth / 2 - innerWidth / 2) <= 2))
    }
    await card.locator('input[autocomplete="off"]').fill('test-encryption-password')
    await card.locator('form button[type="submit"]').click()
    await pageToUse.waitForURL('**/cloud')
    await card.locator('[data-status="unlocked"]').waitFor({ state: 'attached' })
    await card.locator('[data-testid="server-cloud-project-catalog"]').waitFor()
    return card
  }

  async function returnFromNewProject(card, name) {
    const panel = card.getByTestId('cloud-project-read')
    await panel.locator('.detail-header h1').filter({hasText:name}).waitFor()
    assert.equal(await panel.locator('.detail-header h1').innerText(), name)
    await card.getByTestId('cloud-project-back').click()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
  }

  // The server commits the encrypted events, but the client loses the reply.
  // Recovery must verify those same events in the server history, once each.
  async function recoverLostWrite(action, error, done) {
    await page.evaluate(() => {
      const original = window.fetch
      const history = []
      window.lostWorkspaceReceipt = false
      window.fetch = async (...args) => {
        const response = await original(...args)
        if (!window.lostWorkspaceReceipt && response.ok && response.url.includes('/workspace/push?')) {
          window.lostWorkspaceReceipt = true
          throw new TypeError('Workspace response lost')
        }
        // Capture the body at receipt. Chromium can discard a no-store
        // response before Playwright has inspected the resulting UI.
        if (window.lostWorkspaceReceipt && response.ok && (args[1]?.method ?? 'GET') === 'GET'
          && response.url.includes('/recovery/encrypted/history?')) {
          history.push(response.clone().json())
        }
        return response
      }
      window.verifyReceipt = async sent => {
        window.fetch = original
        delete window.verifyReceipt
        delete window.lostWorkspaceReceipt
        const received = (await Promise.all(history)).flatMap(batch => batch.items)
        return sent.length > 0 && sent.every(({event, object}) => received.some(item =>
          item.event.event_id === event.event_id && item.event.revision === event.revision
          && item.object.nonce === object.nonce && item.object.ciphertext === object.ciphertext))
      }
    })
    let writes = 0
    const count = request => { if (request.url().includes('/workspace/push?')) writes++ }
    page.on('request', count)
    try {
      const [push] = await Promise.all([page.waitForResponse('**/workspace/push?*'), action()])
      assert.equal(push.status(), 200)
      await page.waitForFunction(() => window.lostWorkspaceReceipt)
      await done.waitFor()
      assert.equal(await error.isVisible(), false)
      assert.ok(await page.evaluate(sent => window.verifyReceipt(sent), push.request().postDataJSON().items),
        'Missing committed event in the recovery response')
      assert.equal(writes, 1)
      return push
    } finally { page.off('request', count) }
  }

  async function createProject() {
    const card = await unlock(page, true)
    await card.getByTestId('cloud-sync-setup').click()
    if (fixture.shopRoundtrip) {
      const goGame = () => page.locator('a[href="/cloud?section=game"]:visible').first().click()
      const goProjects = () => page.locator('a[href="/cloud"]:visible').first().click()
      await card.getByTestId('new-project').waitFor()
      await goGame()
      const account = card.getByTestId('account-game-page')
      const genesis = '**/account/push?web_game_version=2*'
      let saved = 0
      await page.route(genesis, async route => {
        saved = (await route.fetch()).status()
        await route.fulfill({ status: 503 })
      }, { times: 1 })
      await account.getByTestId('start-game').click()
      await account.locator('[role="alert"] button').waitFor()
      assert.equal(saved, 200)
      assert.equal(await account.getByTestId('start-game').isDisabled(), true)
      await account.locator('[role="alert"] button').click()
      await account.getByTestId('cloud-game-coins').waitFor()
      await goProjects()
      await card.getByTestId('new-project').waitFor()
      await goGame()
      await account.getByTestId('cloud-game-coins').waitFor()
      assert.equal(await account.getByTestId('start-game').count(), 0)
      await goProjects()
    }
    if (fixture.folderRoundtrip) {
      await card.getByTestId('new-folder').click()
      await page.locator('#folder-name').fill('Проза')
      await page.locator('.folder-dialog-form button[type=submit]').click()
      await card.locator('.project-folder__title').filter({hasText:'Проза'}).waitFor()
    }
    await card.getByTestId('new-project').click()
    const form = page.locator('.project-create-modal')
    await form.locator('#project-name').fill(fixture.expectedProjectName)
    if (fixture.completion || fixture.streakRoundtrip || fixture.shopRoundtrip) {
      await form.locator('#project-goal').fill('2000')
      await form.locator('[name=no_deadline]').uncheck()
      assert.equal(await form.locator('#project-personal-goal').inputValue(), '2000')
    }
    if (fixture.stageConflict) await form.locator('[name=stages_enabled]').check()
    if (fixture.folderRoundtrip) await form.locator('#project-total').fill('10')
    if (fixture.clearDocument) await form.locator('#project-work-method').selectOption('app')
    if (fixture.progressRoundtrip) {
      if (process.env.WORTA_TEST_SCREENSHOTS) {
        await page.emulateMedia({ colorScheme: 'dark' })
        await page.waitForFunction(() => {
          const label = document.querySelector('.project-create-modal .cover-editor__choose')
          return label && getComputedStyle(label).backgroundColor === 'rgb(48, 50, 56)'
        })
        await capture('create-manual')
      }
      await form.locator('#project-streak-enabled').uncheck()
      assert.equal(await form.locator('#project-auto-freeze').count(), 0)
      await form.locator('#project-streak-enabled').check()
      await form.locator('#project-auto-freeze').uncheck()
      await form.locator('#project-work-method').selectOption('app')
      await form.locator('#project-total').fill('4')
      await capture('create-project')
      const buffer = Buffer.from(await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 200
        canvas.height = 300
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = '#ee2288'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        return canvas.toDataURL().split(',')[1]
      }), 'base64')
      await form.locator('input[type=file]').setInputFiles({name:'cover.png', mimeType:'image/png', buffer})
      await page.locator('.cover-cropper__actions button').last().click()
      await form.locator('.cover-editor__thumbnail').waitFor()
    }
    const opening = fixture.progressRoundtrip && page.waitForRequest(r => r.url().includes('workspace_bootstrap='))
    await form.locator('button[type="submit"]').click()
    if (opening) {
      const request = await opening
      const {items} = request.postDataJSON()
      assert.deepEqual(items.map(item => item.event.entity_type), ['project_metadata', 'progress'])
      assert.equal(items[1].event.project_id, items[0].event.project_id)
      assert.equal(items[1].event.entity_id, 'project')
      assert.equal(items[1].event.revision, 1)
      assert.ok(!request.postData().includes(fixture.expectedProjectName))
    }
    await returnFromNewProject(card, fixture.expectedProjectName)
    const tile = card.locator('[data-cloud-project-id]').getByText(fixture.expectedProjectName, { exact: true })
    await tile.waitFor()
    const id = await tile.evaluate(el => el.closest('[data-cloud-project-id]').dataset.cloudProjectId)
    return { card, form, id }
  }

  const open = async (card, projectId) => {
    await card.locator(`[data-cloud-project-id="${projectId}"]`).press('Enter')
    const panel = card.locator('[data-testid="cloud-project-read"]')
    await panel.waitFor()
    assert.equal(await card.locator('[data-testid="server-cloud-project-catalog"]').count(), 0)
    assert.equal(await card.getByTestId('cloud-project-back').evaluate(button => button === document.activeElement), true)
    return panel
  }

  const setRussianDarkAppearance = async () => {
    await page.locator('.sidebar-toggle[aria-expanded="false"]').click()
    await page.locator('a.navigation-link[href="/cloud?section=settings"]').click()
    const form = page.locator('.settings-layout')
    const language = form.locator('#settings-language')
    const theme = form.locator('#settings-theme')
    await language.waitFor()
    if (await language.inputValue() !== 'ru' || await theme.inputValue() !== 'dark') {
      await language.selectOption('ru')
      await theme.selectOption('dark')
      await form.locator('.settings-actions button').click()
      await form.locator('.settings-message[role=status]').waitFor()
    }
    await page.locator('html[lang=ru][data-theme=dark]').waitFor()
    await page.locator('a.navigation-link[href="/cloud"]').click()
    await page.waitForURL('**/cloud')
  }

  const phoneActions = async panel => {
    await panel.locator('.phone-actions [aria-haspopup="dialog"]').click()
    const sheet = panel.locator('dialog[open]:has(.project-actions)')
    await sheet.waitFor()
    return sheet
  }

  function checkMergedEvent(response, value, previous) {
    assert.equal(response.status(), 200)
    const request = response.request()
    const payload = request.postDataJSON()
    assert.equal(payload.items.length, 1)
    const [item] = payload.items
    const { event } = item
    if (/^\d+$/.test(value)) {
      // Only compare full values, as ciphertext can contain a run of digits.
      const fields = [payload, item, event, item.object].flatMap(Object.values)
      assert.ok(!fields.includes(Number(value)) && !fields.includes(value))
    } else assert.ok(!request.postData().includes(value))
    if (previous) {
      assert.equal(new URL(response.url()).searchParams.get('workspace_parent'), previous.event_id)
      assert.equal(event.project_id, previous.project_id)
      assert.equal(event.entity_type, previous.entity_type)
      assert.equal(event.entity_id, previous.entity_id)
      assert.equal(event.revision, previous.revision + 1)
    }
    return event
  }

  async function saveMerged(button, value, previous) {
    const [response] = await Promise.all([
      button.page().waitForResponse(r => r.url().includes('/workspace/push?') && r.request().method() === 'POST'),
      button.click(),
    ])
    await button.waitFor({ state: 'hidden' })
    return checkMergedEvent(response, value, previous)
  }

  async function reloadEditor(page) {
    // pagehide logs out a non-remembered session. The outgoing login form
    // starts a registration GET that WebKit can reject before it reaches
    // the network. Playwright reports that console message as a pageerror.
    const registration = new URL('/api/v1/auth/registration', origin)
    let unloadingGet = false
    const observe = message => {
      if (message.text() === 'editor:pagehide-get') unloadingGet = true
      if (message.text() === 'editor:uncaught') pageErrors.push('Uncaught error during reload')
    }
    const checkError = error => {
      // Playwright splits the message after "https:" and the first slash.
      if (unloadingGet && error.name === 'Fetch API cannot load https'
        && error.message === `/${registration.host}${registration.pathname} due to access control checks.`) {
        unloadingGet = false
      } else reportPageError(error)
    }
    if (browser === webkit) {
      page.on('console', observe)
      page.off('pageerror', reportPageError).on('pageerror', checkError)
      await page.evaluate(url => {
        for (const event of ['error', 'unhandledrejection']) {
          window.addEventListener(event, () => console.debug('editor:uncaught'))
        }
        window.addEventListener('pagehide', () => {
          const fetch = window.fetch
          window.fetch = (input, options) => {
            if (new URL(input, location.href).href === url && (options?.method ?? 'GET') === 'GET') {
              console.debug('editor:pagehide-get')
            }
            return fetch(input, options)
          }
        }, { capture: true, once: true })
      }, registration.href)
    }
    // Restore the strict listener as soon as the new document is committed.
    await page.reload({ waitUntil: 'commit' })
    if (browser === webkit) {
      page.off('pageerror', checkError).on('pageerror', reportPageError)
      page.off('console', observe)
    }
    const [policy] = await Promise.all([
      page.waitForResponse(r => r.url() === registration.href && r.request().method() === 'GET'),
      page.waitForURL('**/login'),
    ])
    assert.equal(policy.status(), 200)
  }

  const mapFrame = panel => panel.frameLocator('.mindmap-editor__frame')
  const openResource = async (panel, section) => {
    await panel.locator(`[data-panel="${section}"]`).click()
    await panel.page().waitForURL('**/cloud?section=' + section)
    await panel.locator('.notes-back-link').waitFor()
    await panel.locator(section === 'maps' ? '.mindmap-editor__frame' : '.notes-search').waitFor()
    assert.equal(await panel.locator('.workspace-tabs, .stage-picker').count(), 0)
  }
  const backToOwner = async (panel, stageName) => {
    await panel.locator('.notes-back-link').click()
    await panel.page().waitForURL('**/cloud')
    await panel.getByTestId(stageName ? 'cloud-project-notes-select' : 'cloud-project-back').waitFor()
    if (stageName) assert.equal(await panel.locator('.detail-header h1').innerText(), stageName)
  }
  const switchResource = async (panel, section, stageName) => {
    await backToOwner(panel, stageName)
    await openResource(panel, section)
  }
  const renameRoot = async (panel, title, previous) => {
    const frame = mapFrame(panel)
    await frame.locator('me-root me-tpc').first().click()
    await panel.page().keyboard.press('Space')
    await frame.locator('#input-box').fill(title)
    const published = panel.page().waitForResponse(r => r.url().includes('/workspace/push?') && r.ok())
    await frame.locator('#input-box').press('Enter')
    const response = await published
    await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
    await frame.locator('me-tpc').filter({hasText:title}).first().waitFor()
    if (fixture.progressRoundtrip) return checkMergedEvent(response, title, previous)
  }
  async function checkFloatingNote(panel) {
    const note = panel.locator('.note-card')
    const frame = mapFrame(panel)
    const floating = frame.locator('.mind-elixir-toolbar.rb .nfprogress-floating-control').last()
    await floating.scrollIntoViewIfNeeded()
    const box = await floating.boundingBox()
    const hit = await panel.page().evaluate(({x,y,width,height}) => {
      const el = document.elementFromPoint(x + width / 2, y + height / 2)
      return el?.closest('.notification')?.innerText ?? el?.tagName
    }, box)
    assert.equal(hit, 'IFRAME')
    await floating.click()
    const edit = frame.locator('#input-box')
    if (fixture.progressRoundtrip) {
      // Hold the first real acknowledgement until the next in-place edit is active.
      await page.evaluate(() => {
        const original = window.fetch
        const hold = new Promise(resolve => { window.releaseMapResponse = resolve })
        window.fetch = async (...args) => {
          const response = await original(...args)
          if (response.url.includes('/workspace/push?')) {
            window.fetch = original
            await hold
          }
          return response
        }
      })
      try {
        await edit.fill('Черновая метка')
        await Promise.all([page.waitForResponse('**/workspace/push?*'), edit.press('Enter')])
          .catch(async cause => { throw new Error(await panel.locator('.mindmap-editor').innerText(), {cause}) })
        await frame.locator('me-tpc').filter({hasText:'Черновая метка'}).first().click()
        await page.keyboard.press('Space')
        await edit.fill('Метка сюжета')
      } finally { await page.evaluate(() => { window.releaseMapResponse(); delete window.releaseMapResponse }) }
      await panel.locator('.mindmap-editor__status ion-spinner').waitFor({state:'detached'})
      assert.ok(await edit.evaluate(el => el.contains(document.activeElement)))
    } else await edit.fill('Метка сюжета')
    let denied = 0
    const rejectMap = route => { denied++; return route.fulfill({ status: 503 }) }
    if (fixture.progressRoundtrip) {
      // Switching before the debounce must wait for an authenticated save.
      await page.route('**/workspace/push?*', rejectMap)
    }
    await edit.press('Enter')
    const topic = frame.locator('me-tpc').filter({hasText:'Метка сюжета'}).first()
    await topic.waitFor()
    if (fixture.progressRoundtrip) {
      // Leaving for the Notes section must be blocked by a failed map save.
      const mapUrl = page.url()
      await page.locator('a[href="/cloud?section=notes"]:visible').first().click()
      await panel.locator('.mindmap-editor__error').waitFor({timeout:5000}).catch(async cause => {
        throw new Error(JSON.stringify({denied, active: new URL(page.url()).searchParams.get('section'),
          status: await panel.locator('.mindmap-editor__status').allTextContents()}), {cause})
      })
      await page.unroute('**/workspace/push?*', rejectMap)
      assert.ok(denied > 0)
      assert.equal(page.url(), mapUrl)
      assert.equal(await panel.locator('.notes-search').count(), 0)
      assert.ok(await topic.isVisible())
      // A different device advances the account cursor while this draft is unsaved.
      const primaryContext = context
      const peer = await launch(profile + '-map-peer')
      const peerContext = context
      context = primaryContext
      try {
        const peerCard = await unlock(peer)
        await peerCard.getByTestId('new-folder').click()
        await peer.locator('#folder-name').fill('Другая папка')
        await peer.locator('.folder-dialog-form button[type=submit]').click()
        await peerCard.locator('.project-folder__title').filter({hasText:'Другая папка'}).waitFor()
      } finally { await peerContext.close() }
      await page.bringToFront()
      await panel.locator('.mindmap-editor__actions button').last().click()
    }
    await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
    if (fixture.progressRoundtrip) {
      const initialContext = context
      const peer = await launch(profile + '-map-conflict')
      const secondContext = context
      context = initialContext
      try {
        const id = await panel.getAttribute('data-project-id')
        const other = await open(await unlock(peer), id)
        await openResource(other, 'maps')
        // Each newer edit must be verified against the other device's head.
        let head
        for (const [remote, local] of [['Первая карта', 'Черновик карты'], ['Вторая карта', 'Моя карта']]) {
          await peer.bringToFront()
          head = await renameRoot(other, remote, head)
          await page.bringToFront()
          head = await renameRoot(panel, local, head)
          await frame.locator('me-root me-tpc').filter({hasText:local}).waitFor()
          await topic.waitFor()
        }
      } finally { await secondContext.close() }
    }
    await capture('floating-note')
    await switchResource(panel, 'notes')
    await note.filter({hasText:'Метка сюжета'}).locator('.note-card__header button').click()
    await page.locator('#note-title').fill('Герой на карте')
    await page.locator('.note-content-editor[contenteditable=true]').fill('Изменено в списке')
    if (fixture.progressRoundtrip) {
      await recoverLostWrite(() => page.locator('.note-form button[type=submit]').click(),
        page.locator('.note-form__error'), note.filter({hasText:'Герой на карте'}))
    } else await page.locator('.note-form button[type=submit]').click()
    await note.filter({hasText:'Герой на карте'}).waitFor()
    if (fixture.progressRoundtrip) {
      const manual = note.filter({hasText:'Линия героя'})
      await manual.locator('.note-card__actions > button').first().click()
      await panel.locator('.note-card--pinned').waitFor({state:'detached'})
      await note.first().filter({hasText:'Герой на карте'}).waitFor()
      const mixed = page.waitForResponse(r => r.url().includes('/workspace/push?'))
      await manual.locator('.note-card__actions > button').nth(1).click()
      const result = await mixed
      assert.ok(result.ok(), String(result.status()))
      assert.equal(new URL(result.url()).searchParams.getAll('note_parent').length, 2)
      assert.deepEqual(result.request().postDataJSON().items.map(item => item.event.entity_type), ['note', 'map'])
      await note.first().filter({hasText:'Линия героя'}).waitFor()
      await manual.locator('.note-card__actions > button').first().click()
      await panel.locator('.note-card--pinned').waitFor()
    }
    if (fixture.progressRoundtrip) {
      const search = panel.locator('.notes-search input')
      await search.fill('  КАРТА  ')
      assert.equal(await note.count(), 1)
      await note.getByRole('button', {name:/Показать заметку на карте|Show note on map/}).press('Enter')
      await frame.locator('me-tpc.selected').filter({hasText:'Изменено в списке'}).waitFor()
    } else await switchResource(panel, 'maps')
    const revised = frame.locator('me-tpc').filter({hasText:'Изменено в списке'}).first()
    await revised.waitFor()
    if (fixture.progressRoundtrip) {
      // Cancelling a touch drag must neither move the note nor leave a live pointer handler.
      const bounds = await revised.boundingBox()
      const x = bounds.x + bounds.width/2, y = bounds.y + bounds.height/2
      const touch = { pointerId: 71, pointerType: 'touch', button: 0, clientX: 100, clientY: 100 }
      await revised.dispatchEvent('pointerdown', touch)
      await revised.dispatchEvent('pointermove', {...touch, clientY: 170})
      assert.ok((await revised.boundingBox()).y > bounds.y + 60)
      await revised.dispatchEvent('pointercancel', touch)
      await revised.dispatchEvent('pointermove', {...touch, clientY: 140})
      assert.equal((await revised.boundingBox()).y, bounds.y)
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x - 45, y, {steps: 10})
      await page.mouse.up()
      assert.ok((await revised.boundingBox()).x < bounds.x - 40)
      await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
      await revised.click()
      assert.equal(await revised.evaluate(el => document.activeElement?.contains(el) && document.hasFocus()), true)
      await page.keyboard.press('Space')
      await edit.fill('Исправлено перед выходом')
      const unavailable = route => route.fulfill({ status: 503 })
      await page.route('**/workspace/push?*', unavailable)
      await edit.press('Enter')
      await panel.locator('.notes-back-link').click()
      await panel.locator('.mindmap-editor__error').waitFor()
      await page.unroute('**/workspace/push?*', unavailable)
      await frame.locator('me-tpc').filter({hasText:'Исправлено перед выходом'}).first().waitFor()
      // The caller retries Back, then checks the result in a new browser profile.
      return
    }
    await switchResource(panel, 'notes')
  }
  const checkRevised = async panel => {
    await panel.locator('.stage-open-button').filter({hasText:'Revised stage'}).click()
    await panel.locator('[data-panel="texts"]').click()
    await panel.locator('.tiptap').getByText('Web revision', {exact:true}).waitFor()
    await panel.locator('.document-editor-view__back').click()
    await openResource(panel, 'notes')
    await panel.getByText('Updated note body', {exact:true}).waitFor()
    await switchResource(panel, 'maps', 'Revised stage')
    await mapFrame(panel).locator('me-tpc').filter({hasText:'Web revision'}).waitFor()
  }

  const verify = async (pageToUse) => {
    const panel = await open(await unlock(pageToUse), fixture.projectId)
    const notes = panel.locator('[data-testid="cloud-project-notes"]')
    await notes.waitFor({ timeout: 60000 }).catch(async error => {
      const code = await panel.locator('[data-read-code]').first().getAttribute('data-read-code', {timeout: 1000}).catch(() => null)
      throw new Error('Project recovery failed: ' + (code ?? new URL(pageToUse.url()).pathname), {cause: error})
    })
    assert.equal(await notes.locator('.detail-header h1').innerText(), fixture.expectedProjectName)
    const stages = panel.locator('[data-stage-id]')
    assert.equal(await stages.count(), fixture.stages?.length ?? 1)
    if (fixture.stages?.length) {
      const ids = await stages.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-stage-id')))
      assert.deepEqual(ids, fixture.stages)
      await panel.locator(`[data-stage-id="${fixture.stageId ?? fixture.stages[0]}"] .stage-open-button`).click()
      await panel.getByTestId('cloud-project-notes-select').waitFor()
      const heading = await panel.locator('.detail-header h1').boundingBox()
      assert.ok(heading && heading.y >= 0 && heading.y < await pageToUse.evaluate(() => innerHeight),
        'the selected stage must open inside the visible workspace')
    }
    const stageName = fixture.stages?.length ? await panel.locator('.detail-header h1').innerText() : undefined
    const chooseSection = async section => {
      if (section === 'notes') await openResource(panel, section)
      else {
        await panel.locator('[data-panel="' + section + '"]').click()
        await pageToUse.waitForURL('**/cloud?section=' + section)
      }
      const navigation = pageToUse.locator(pageToUse.viewportSize().width < 600 ? '.mobile-navigation' : '#primary-navigation')
      // A resource opened from a stage keeps the Projects route active.
      const link = navigation.locator('a[href="/cloud"]')
      await link.and(pageToUse.locator('[aria-current=page]')).waitFor({state:'attached'})
    }
    await chooseSection('notes')
    assert.equal(await panel.getByTestId('cloud-document-list').count(), 0)
    await panel.locator('.note-card').filter({ hasText: fixture.expectedContent }).waitFor()
    if (fixture.manuscript) {
      await backToOwner(panel, stageName)
      await chooseSection('texts')
      assert.equal(await panel.locator('.notes-grid').count(), 0)
      const editor = panel.locator('.tiptap[contenteditable="true"]')
      await editor.locator('strong').filter({ hasText: fixture.manuscript }).waitFor()
      assert.equal(await editor.locator('a, img, iframe').count(), 0)
      if (fixture.reload) {
        await panel.locator('.document-editor-view__back').click()
        await chooseSection('notes')
        await backToOwner(panel, stageName)
        await chooseSection('texts')
        await editor.locator('strong').filter({ hasText: fixture.manuscript }).waitFor()
      }
      await editor.press('Shift+Tab')
      assert.equal(await editor.evaluate(element => element === document.activeElement), false)
    }
    assert.equal(await panel.getByRole('alert').count(), 0)
    assert.equal(await pageToUse.locator('#main-content').evaluate(main => main.scrollWidth <= main.clientWidth), true)
    if (process.env.WORTA_WORKSPACE_SCREENSHOTS) {
      const width = pageToUse.viewportSize().width
      await pageToUse.screenshot({ path: `${process.env.WORTA_WORKSPACE_SCREENSHOTS}/workspace-${width}.png` })
    }
  }

  if (fixture.mixedAccount) {
    const card = await unlock(page)
    await card.getByTestId('new-project').click()
    const form = page.locator('.project-create-modal')
    await form.locator('#project-name').fill('Companion project')
    await form.locator('button[type="submit"]').click()
    await returnFromNewProject(card, 'Companion project')
    await card.locator('[data-cloud-project-id]').getByText('Companion project', {exact:true}).waitFor({timeout:8000})
      .catch(async () => { throw new Error(await card.innerText()) })
    const panel = await open(card, fixture.mixedAccount)
    await checkRevised(panel)
  } else if (fixture.writingReward) {
    const panel = await open(await unlock(page), fixture.writingReward)
    await panel.locator('.stage-open-button').filter({hasText:'Web chapter'}).click()
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await page.waitForFunction(expected => {
      const value = document.querySelector('[data-testid="cloud-game-coins"]')?.textContent
      return value && Number(value.replace(/\s/g,'').replace(',','.')) === expected
    }, Math.round(fixture.balance))
    await panel.locator('[data-game-tab="inventory"]').click()
    const coins = await panel.getByTestId('cloud-game-coins').innerText()
    if (Number(coins.replace(/\s/g,'').replace(',','.')) !== fixture.balance) throw new Error('Wrong reward balance')
  } else if (fixture.gameAfterSale) {
    const card = await unlock(page)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    const panel = card.getByTestId('account-game-page')
    await panel.locator('[data-game-tab="shop"]').click()
    assert.equal(await card.getByTestId('server-cloud-project-catalog').count(), 0)
    await panel.getByTestId('cloud-game-coins').filter({hasText:/72[.,]8/}).waitFor({timeout:8000})
    await panel.locator('[data-game-tab="inventory"]').click()
    await panel.getByTestId('cloud-game-inventory').waitFor()
    assert.equal(await panel.locator('.item-card').filter({hasText:'Микро зелье здоровья'}).count(),0)
  } else if (fixture.desktopReply) {
    const panel = await open(await unlock(page), fixture.desktopReply)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await panel.locator('[data-game-tab="inventory"]').click()
    await panel.getByTestId('cloud-game-inventory').waitFor()
    await panel.locator('[data-game-tab="shop"]').click()
    const shop = panel.getByTestId('game-shop')
    // The full shop includes the original three perfumes and 26 writing bonuses.
    for (const [value, count] of [['Предметы', 12], ['Парфюм', 29], ['Зелья', 21]]) {
      await shop.locator(`.item-category[value="${value}"]`).click({timeout:8000})
      assert.equal(await shop.locator('.item-card').count(), count)
      if (value === 'Парфюм') {
        const bottles = await shop.locator('.item-details').evaluateAll(buttons => buttons.map(button => button.value))
        assert.equal(new Set(bottles).size, count)
        for (const name of ['First Cherry', 'My Dance', 'Marocco&Bejuin', 'Lavender Margins', 'Poppies in the Epilogue']) {
          assert.ok(bottles.includes(name), name)
        }
      }
    }
    await shop.locator('.item-details').first().click({timeout:8000})
    await page.locator('.purchase-confirm__actions button').last().click()
    await panel.getByTestId('cloud-game-coins').filter({hasText:'51'}).waitFor({timeout:8000})
    await page.locator('a[href="/cloud?section=texts"]:visible').first().click()
    await page.locator('.document-link').filter({hasText:'Web chapter'}).click()
    await panel.locator('.tiptap').getByText('From Desktop').waitFor({timeout:6000})
    await panel.locator('.document-editor-view__back').click()
    await openResource(panel, 'notes')
    await panel.getByText('Desktop note', {exact:true}).waitFor({timeout:6000})
    await switchResource(panel, 'maps', 'Web chapter')
    await mapFrame(panel).locator('me-tpc').filter({hasText:'Desktop map'}).waitFor()
  } else if (fixture.nativePlan) {
    const panel = await open(await unlock(page), fixture.nativePlan)
    await panel.getByTestId('edit-project').click()
    const edit = page.locator('#project-edit-form')
    const toggle = edit.getByRole('switch', { name: /Cloud sync|Синхронизация с облаком/ })
    const engine = process.env.WORTA_TEST_BROWSER
    await edit.waitFor()
    await capture(engine + '-edit-wide')
    await toggle.waitFor()
    for (const enabled of [false, true]) {
      const confirmed = page.waitForResponse(r => r.url().includes('/project-pauses?') && r.ok())
      await toggle.click()
      await confirmed
      await page.waitForFunction(value => {
        const input = document.querySelector('#project-edit-form [role=switch]')
        return input && !input.disabled && input.checked === value
          && document.querySelector('button[form="project-edit-form"]').disabled === !value
      }, enabled)
      if (!enabled) await capture(engine + '-edit-paused')
    }
    await edit.locator('#edit-project-name').fill('Из браузера')
    const reply = page.waitForResponse(r => r.url().includes('/workspace/push?'))
    await page.locator('button[form="project-edit-form"]').click()
    assert.equal((await reply).status(),200)
    await edit.waitFor({state:'hidden'})
    await panel.getByTestId('edit-project').click()
    assert.equal(await edit.locator('#edit-project-name').inputValue(), 'Из браузера')
    await context.close()
    page = await launch(profile + '-return', {width:390,height:844})
    const reopened = await open(await unlock(page), fixture.nativePlan)
    await (await phoneActions(reopened)).getByTestId('edit-project').click()
    assert.equal(await page.locator('#edit-project-name').inputValue(), 'Из браузера')
    await page.locator('#project-edit-form [role=switch]:checked:enabled').waitFor()
    await capture(engine + '-edit-narrow')
    assert.ok(await page.locator('#project-edit-form').evaluate(form => form.scrollWidth <= form.clientWidth + 1))
  } else if (fixture.catalogReply) {
    const card = await unlock(page)
    await card.locator('.project-folder').filter({hasText:'Из Desktop'}).locator('[data-cloud-project-id]').waitFor()
  } else if (fixture.mapReply) {
    const panel = await open(await unlock(page), fixture.mapReply)
    await openResource(panel, 'notes')
    await panel.locator('.note-card').filter({hasText:'Герой на карте'}).getByText('Desktop revision').waitFor()
    await switchResource(panel, 'maps')
    await mapFrame(panel).locator('me-tpc').filter({hasText:'Desktop revision'}).first().waitFor()
  } else if (fixture.missedDay) {
    const stayOpen = process.env.WORTA_TEST_BROWSER === 'webkit'
    const later = new Date(Date.now() + 3 * 86400000)
    if (!stayOpen) await page.clock.setFixedTime(later)
    const card = await unlock(page)
    let settlements = 0
    page.on('request', request => {
      if (request.url().includes('account/push?web_game_version=1')) settlements++
    })
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    const streak = page.locator('.sidebar-global-streak strong')
    if (stayOpen) {
      await streak.filter({hasText:/^1$/}).waitFor()
      assert.equal(settlements, 0)
      await page.clock.setFixedTime(later)
    }
    await streak.filter({hasText:/^0$/}).waitFor({timeout: 30000})
    assert.equal(await card.locator('.overview progress').nth(1).getAttribute('value'), '95')
    await page.locator('a[href="/cloud"]:visible').first().click()
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    assert.equal(await card.locator('.overview progress').nth(1).getAttribute('value'), '95')
    assert.equal(settlements, 1)
    assert.equal(await card.locator('.overview progress').last().getAttribute('value'), '20')
    await card.locator('[data-game-tab="cabinet"]').click()
    const cabinet = card.locator('#game-panel-cabinet')
    const library = cabinet.locator('[data-action="library"]')
    await library.click()
    assert.equal(await library.getAttribute('aria-pressed'), 'true')
    await cabinet.locator('[data-object="m0"]').click()
    const book = cabinet.locator('dialog[open]')
    assert.match(await book.innerText(), /100%/)
    assert.equal(await book.locator('h2').innerText(), 'Web novel')
    assert.equal(await book.locator('.volume:not(.original) .book-cover').count(), 1)
    assert.equal(await cabinet.locator('[role="tablist"]').count(), 0)
    assert.equal(await book.locator('.book-milestones').innerText(), '10% · 25% · 50% · 75% · 90% · 100%')
    await book.locator('.game-detail-close').click()
    await library.click()
    await cabinet.locator('[data-object="all"]').click()
    assert.equal(await book.locator('.book-row').count(), 1)
    await book.locator('.game-detail-close').click()
    await cabinet.locator('[data-action="zoom"]').click()
    assert.equal(await cabinet.locator('[data-object^="r"]').count(), 8)
    assert.equal(await cabinet.locator('[data-locked="true"]').count(), 3)
    await cabinet.locator('[data-object="r5"]').click()
    assert.equal(await book.locator('progress').getAttribute('value'), '1')
    await book.locator('[data-set="authors_library"]').click()
    assert.equal(await book.locator('.set-member').count(), 3)
    assert.equal(await book.locator('.relic-details > strong').count(), 0)
    await book.locator('[data-action="back"]').click()
    await book.locator('.game-detail-close').click()
    await cabinet.locator('[data-object="r0"]').click()
    await book.locator('[data-set="manuscript_path"]').click()
    assert.equal(await book.locator('.set-member').count(), 5)
    assert.match(await book.locator('.relic-details > strong').innerText(), /\+3%$/)
    await book.locator('.game-detail-close').click()
    await card.locator('[data-game-tab="growth"]').click()
    await card.locator('#growth-tab-skills').click()
    assert.equal(await card.locator('#growth-panel-skills .notice strong').innerText(), '0')
    assert.deepEqual(await card.locator('#growth-panel-skills .skill-level').allInnerTexts(), ['1','0','1'])
    assert.equal(await card.locator('#growth-panel-skills button:disabled').count(), 3)
    await page.getByTestId('notification-trigger').click()
    await page.locator('.notification-center__item').filter({hasText:'🥺'}).waitFor()
    assert.equal(await page.locator('.notification-center__item').filter({hasText:'🥺'}).count(), 1)
    if (fixture.activateSurge) {
      await page.locator('.notification-center-modal button').first().click()
      await page.locator('.notification-center-modal').waitFor({state:'hidden'})
      await card.locator('[data-game-tab="shop"]').click()
      await card.getByTestId('game-shop').locator('.item-details[value="Искра вдохновения"]').click()
      await page.locator('.purchase-confirm__actions button').last().click()
      await card.getByTestId('cloud-game-coins').filter({hasText:/205[.,]5/}).waitFor()
      await card.locator('[data-game-tab="inventory"]').click()
      const inventory = card.getByTestId('cloud-game-inventory')
      const spark = inventory.locator('.item-details[value="Искра вдохновения"]')
      await spark.click()
      await inventory.locator('[data-action="use"]').click()
      await spark.waitFor({state:'detached'})
      await card.locator('[data-game-tab="growth"]').click()
      const boost = card.locator('#growth-panel-inspiration .feature-card').first()
      const activated = page.waitForResponse(r => r.url().includes('account/push?web_game_version=6'))
      await boost.locator('button:enabled').click()
      assert.ok((await activated).ok())
      await boost.locator('.status').waitFor()
      assert.ok(await boost.locator('button').isDisabled())
      await card.locator('[data-game-tab="challenges"]').click()
      const choices = card.locator('.challenge-grid .option-card')
      assert.equal(await choices.count(),4)
      const selectedWeek = page.waitForResponse(r => r.url().includes('account/push?web_game_version=10'))
      await choices.first().locator('button:enabled').click()
      const response = await selectedWeek
      assert.equal(response.status(),200)
      assert.ok(!response.request().postData().includes('week_start'))
      await card.locator('.current-challenge progress[value="0"]').waitFor()
      await card.locator('[data-game-tab="sessions"]').click()
      await card.locator('.session-form input:enabled').fill('200')
      const started = page.waitForResponse(r => r.url().includes('account/push?web_game_version=11'))
      await card.locator('.session-form button[type=submit]').click()
      const reply = await started
      assert.equal(reply.status(),200)
      assert.ok(!reply.request().postData().includes('target_symbols'))
      await card.locator('.active-session progress[max="200"]').waitFor()
    }
  } else if (fixture.sessionResult) {
    await page.clock.setFixedTime(new Date(Date.now()+3*86400000))
    const panel = await unlock(page)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await panel.locator('[data-game-tab="sessions"]').click()
    await panel.locator('.session-history .result-success').waitFor()
    assert.equal(await panel.locator('.session-history li').count(),1)
    await panel.getByTestId('cloud-game-coins').filter({hasText:/^288$/}).waitFor()
    await panel.locator('.session-form button:enabled').click()
    await panel.locator('.active-session button:enabled').last().click()
    await panel.locator('.session-form button:enabled').waitFor()
    assert.equal(await panel.locator('.session-history li').count(),1)
  } else if (fixture.awards) {
    await page.clock.setFixedTime(new Date(Date.now() + 3*86400000))
    const panel = await unlock(page)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await panel.locator('[data-game-tab="challenges"]').click()
    await panel.locator('.current-challenge progress[value="200"]').waitFor()
    await panel.locator('[data-game-tab="sessions"]').click()
    await panel.locator('.active-session progress[value="200"]').waitFor()
    await panel.locator('[data-game-tab="awards"]').click()
    const form = panel.locator('.award-form')
    const row = name => panel.locator('.award-card').filter({hasText:name})
    const book = row('Книга')
    if (fixture.awards === 'edit') {
      await row('Прогулка').getByText('×1').waitFor()
      await panel.locator('.award-create').click()
      await form.locator('input').first().fill('Книга')
      await form.locator('input[type=number]').first().fill('8')
      const dialog = panel.locator('.game-detail')
      const save = async button => {
        const response = page.waitForResponse(r => r.url().includes('account/push?web_game_version=7'))
        await button.click()
        assert.ok((await response).ok())
        await dialog.waitFor({state:'detached'})
      }
      await save(form.locator('button[type=submit]'))
      await book.click()
      await dialog.locator('.award-edit').click()
      await form.locator('input[type=number]').fill('10')
      await save(form.locator('button[type=submit]'))
      await book.click()
      await dialog.locator('.count-field input').fill('3')
      await save(dialog.locator('.award-buy'))
      await book.getByText('×3').waitFor()
      await book.click()
      assert.equal(await dialog.locator('.count-field input').inputValue(), '1')
      await save(dialog.locator('.award-use'))
      await book.getByText('×2').waitFor()
      await book.click()
      await save(dialog.locator('.award-sell'))
      await book.getByText('×1').waitFor()
      await row('Прогулка').click()
      page.once('dialog', d => d.accept())
      await save(dialog.locator('.danger-button'))
      await row('Прогулка').waitFor({state:'detached'})
    } else {
      await book.getByText('×0').waitFor()
      await panel.getByTestId('cloud-game-coins').filter({hasText:/^88$/}).waitFor()
    }
    assert.equal(await panel.locator('.award-card').count(),1)
    await panel.locator('[data-game-tab="growth"]').click()
    await panel.locator('#growth-tab-quests').click()
    const quests = panel.locator('.quest-card')
    assert.equal(await quests.count(),65)
    const first = panel.locator('[data-quest-id="reach_level_2"]')
    assert.equal(await first.count(),1,await quests.first().innerText())
    await first.locator('button:enabled').waitFor()
    const change = async (card, active) => {
      const response = page.waitForResponse(r => r.url().includes('account/push?web_game_version=8'))
      await card.locator('button').click()
      const saved = await response
      assert.ok(saved.ok())
      assert.ok(!saved.request().postData().includes('reach_level_2'))
      await card.locator(active ? '.status--active' : '.status--available').waitFor()
    }
    if (fixture.awards === 'edit') {
      await change(first,true)
    } else {
      await first.locator('.status--available').waitFor()
      const active = quests.filter({has:page.locator('.status--active')})
      await active.waitFor()
      assert.equal(await active.getAttribute('data-quest-id'),'save_100_coins')
      await change(panel.locator('[data-quest-id="save_100_coins"]'),false)
      assert.equal(await panel.locator('.quest-card .status--active').count(),0)
    }
    await panel.locator('[data-game-tab="bank"]').click()
    const principal = panel.locator('.product-card dd').first()
    const saveBank = async button => {
      const response = page.waitForResponse(r => r.url().includes('account/push?web_game_version=9'))
      await button.click()
      const saved = await response
      assert.equal(saved.status(),200)
      assert.ok(!saved.request().postData().includes('top_up'))
    }
    if(fixture.awards==='edit'){
      await panel.locator('.bank-form button').first().click()
      await panel.locator('.preview-card dd').first().filter({hasText:'100'}).waitFor()
      await saveBank(panel.locator('.bank-form [type=submit]'))
      await principal.filter({hasText:'100'}).waitFor()
      await saveBank(panel.locator('.product-card button').first())
      await principal.filter({hasText:'150'}).waitFor()
    }else{
      await principal.filter({hasText:'175'}).waitFor()
      page.once('dialog',d=>d.accept())
      await saveBank(panel.locator('.product-card .danger-button'))
      await principal.waitFor({state:'detached'})
      await panel.getByTestId('cloud-game-coins').filter({hasText:/^263$/}).waitFor()
    }
  } else if (fixture.consumeSurge) {
    await page.clock.setFixedTime(new Date(Date.now() + 3*86400000))
    const panel = await open(await unlock(page), fixture.consumeSurge)
    for (const [i,total] of ['2200','2300'].entries()) {
      await panel.locator('#progress-new-total').fill(total)
      await panel.locator('.progress-entry-form button[type=submit]').click()
      await panel.locator('.history-table tbody tr').nth(i+2).waitFor()
    }
  } else if (fixture.writeDay) {
    const panel = await open(await unlock(page), fixture.writeDay)
    for (const [i, total] of ['2000','2100'].entries()) {
      await panel.locator('#progress-new-total').fill(total)
      await panel.locator('.progress-entry-form button[type=submit]').click()
      await panel.locator('.history-table tbody tr').nth(i).waitFor()
    }
    if (fixture.spendSkill) {
      const probe = page.waitForResponse(r => r.url().includes('game-reader-capabilities?web_game_version=3'))
      await page.locator('a[href="/cloud?section=game"]:visible').first().click()
      await panel.locator('[data-game-tab="growth"]').click()
      await panel.locator('#growth-tab-skills').click()
      const skill = panel.locator('#growth-panel-skills .feature-card').first()
      assert.deepEqual(await (await probe).json(), {ready:true,missing_devices:0})
      assert.equal(await panel.locator('#growth-panel-skills .notice strong').innerText(), '2')
      await skill.locator('button:enabled').click()
      await skill.locator('.skill-level').filter({ hasText: /^1$/ }).waitFor()
      await panel.locator('[data-game-tab="shop"]').click()
      const shop = panel.getByTestId('game-shop')
      await shop.locator('.item-details[value="Искра вдохновения"]').click()
      await shop.locator('#item-count').fill('2')
      await page.locator('.purchase-confirm__actions button').last().click()
      await panel.getByTestId('cloud-game-coins').filter({hasText:'307'}).waitFor()
      await panel.locator('[data-game-tab="inventory"]').click()
      const inventory = panel.getByTestId('cloud-game-inventory')
      await inventory.locator('.count-badge').filter({hasText:'×2'}).waitFor()
      const used = page.waitForResponse(r => r.url().includes('account/push?web_game_version=4'))
      await inventory.locator('.item-details[value="Искра вдохновения"]').click()
      await inventory.locator('[data-action="use"]').click()
      assert.ok((await used).ok())
      await inventory.locator('.count-badge').filter({hasText:'×1'}).waitFor()
    }
    if (fixture.finishWriting) {
      page.once('dialog', dialog => dialog.accept())
      await panel.getByTestId('complete-project').click()
      await panel.getByTestId('complete-project').waitFor({state:'detached'})
      await page.locator('a[href="/cloud?section=game"]:visible').first().click()
      await panel.locator('[data-game-tab="growth"]').click()
      await panel.locator('[data-game-tab="challenges"]').click()
      const daily=panel.locator('[aria-labelledby="daily-challenge-title"]')
      assert.equal(await daily.locator('.option-card').count(),2)
      await daily.locator('.option-card button:enabled').click()
      await daily.locator('.current-challenge progress[max="3000"]').waitFor()
      await panel.locator('[data-game-tab="growth"]').click()
      const idea=panel.locator('.creative-event')
      await idea.locator('button:enabled').first().click()
      await idea.waitFor({state:'detached'})
      const focus = panel.locator('#growth-panel-inspiration .feature-card').nth(2)
      await focus.locator('button:enabled').click()
      await focus.locator('.status').waitFor()
      await panel.locator('#growth-tab-specialization').click()
      await panel.locator('#growth-panel-specialization .feature-card').nth(1).locator('button:enabled').click()
      await panel.locator('.active-ability button:enabled').click()
      await panel.locator('.active-ability button:disabled').filter({hasText:/Эффект ожидает применения|Effect pending/}).waitFor()
      await panel.locator('[data-game-tab="inventory"]').click()
      const inventory = panel.getByTestId('cloud-game-inventory')
      await inventory.locator('.item-category[value="Предметы"]').click()
      await inventory.locator('.count-badge').filter({hasText:'×2'}).waitFor()
      const consume = page.waitForResponse(r => r.url().includes('account/push?web_game_version=15'))
      const thread = inventory.locator('.item-card').filter({hasText:'×2'})
      await thread.locator('.item-details').click()
      await inventory.locator('[data-action="use"]').click()
      assert.equal((await consume).status(),200)
      const tokenUse = page.waitForResponse(r => r.url().includes('account/push?web_game_version=17'))
      await inventory.locator('.item-details[value="Жетон новой цели"]').click()
      await inventory.locator('[data-action="use"]').click()
      assert.equal((await tokenUse).status(),200)
      const useEffect = async row => {
        const response = page.waitForResponse(r => r.url().includes('account/push?web_game_version=16'))
        await row.locator('.item-details').click()
        await inventory.locator('[data-action="use"]').click()
        assert.equal((await response).status(), 200)
      }
      await useEffect(inventory.locator('.item-card').filter({hasText:/Лотерейный билет|Lottery Ticket/i}))
      await page.locator('.lottery-dialog__result').waitFor()
      await page.locator('.lottery-dialog__card button').click()
      await inventory.locator('.item-category[value="Зелья"]').click()
      await useEffect(inventory.locator('.item-card'))
      await panel.locator('[data-game-tab="overview"]').click()
      await panel.locator('.buff-timer').waitFor()
      await panel.locator('.resource-card').filter({hasText:/Щиты: 1|Shields: 1/}).waitFor()
    }
  } else if (fixture.onlineProject) {
    const card = await unlock(page)
    await card.getByTestId('new-project').click()
    const form = page.locator('.project-create-modal')
    await form.locator('#project-name').fill(fixture.expectedProjectName)
    if (fixture.growth) {
      await form.locator('#project-goal').fill('2000')
      await form.locator('[name=no_deadline]').uncheck()
    }
    if (fixture.opening) {
      await form.locator('#project-total').fill('321')
      await page.evaluate(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original(...args)
          if (response.ok && response.url.includes('workspace_bootstrap=')) {
            window.fetch = original
            throw new TypeError('Opening response lost')
          }
          return response
        }
      })
      const first = page.waitForRequest(r => r.url().includes('workspace_bootstrap='))
      await form.locator('button[type="submit"]').click()
      await form.locator('.form-error-summary').waitFor()
      assert.equal(await form.locator('#project-total').inputValue(), '321')
      const retry = page.waitForRequest(r => r.url().includes('workspace_bootstrap='))
      await form.locator('button[type="submit"]').click()
      assert.ok((await first).postData() === (await retry).postData())
    } else await form.locator('button[type="submit"]').click()
    await returnFromNewProject(card, fixture.expectedProjectName)
    const tile = card.locator('[data-cloud-project-id]').getByText(fixture.expectedProjectName, {exact:true})
    await tile.waitFor({timeout:8000}).catch(async () => { throw new Error(await card.innerText()) })
    const id = await tile.evaluate(el => el.closest('[data-cloud-project-id]').dataset.cloudProjectId)
    if (fixture.catalogRoundtrip) {
      await card.getByTestId('new-folder').click()
      await page.locator('#folder-name').fill('Проза')
      await page.locator('.folder-dialog-form button[type=submit]').click()
      await card.locator('.project-folder__title').filter({hasText:'Проза'}).waitFor()
      await tile.click({button:'right'})
      await page.getByRole('menuitem').filter({hasText:'Проза'}).click()
      await card.locator('.project-folder').filter({hasText:'Проза'}).locator('[data-cloud-project-id]').waitFor()
    }
    const panel = await open(card, id)
    if (fixture.opening || fixture.catalogRoundtrip || fixture.growth) {
      await panel.getByTestId('edit-project').waitFor()
      if (fixture.opening) {
        await panel.getByTestId('edit-project').click()
        const edit = page.locator('#project-edit-form')
        assert.equal(await edit.locator('#edit-project-total').inputValue(), '321')
        await edit.locator('#edit-project-total').fill('654')
        await edit.locator('#edit-project-name').fill('New title')
        await page.evaluate(() => {
          const fetch = window.fetch
          window.fetch = async (...args) => {
            const response = await fetch(...args)
            if (response.ok && response.url.includes('/workspace/push?')) {
              window.fetch = fetch
              throw new TypeError('Edit confirmation lost')
            }
            return response
          }
        })
        const submit = page.locator('button[form="project-edit-form"]')
        await submit.click()
        await edit.locator('.workspace-form-error').waitFor()
        await submit.click()
        await edit.waitFor({state:'hidden'})
        await panel.getByRole('heading', {name:'New title'}).waitFor()
      }
    } else if (fixture.mapRoundtrip) {
      await openResource(panel, 'maps')
      await checkFloatingNote(panel)
    } else {
      await panel.getByTestId('create-stage').click({timeout:6000})
      await page.locator('#stage-name').fill('Web chapter')
      await page.locator('#stage-work-method').selectOption('app')
      await page.locator('button[form="stage-form"]').click()
      await panel.locator('.stage-open-button').filter({hasText:'Web chapter'}).click()
      await panel.locator('[data-panel="texts"]').click()
      await panel.locator('.tiptap').fill('From Chromium')
      await panel.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Сохранено|Saved/}).waitFor()
      await panel.locator('.document-editor-view__back').click()
      await openResource(panel, 'maps')
      await renameRoot(panel, 'Web maps')
      await switchResource(panel, 'notes', 'Web chapter')
      await panel.locator('.new-note-button').click()
      await page.locator('#note-title').fill('Web notes')
      await page.locator('.note-content-editor[contenteditable=true]').fill('Chapter note')
      await page.locator('.note-form button[type=submit]').click()
      await panel.getByText('Chapter note', {exact:true}).waitFor()
      await context.close()
      page = await launch(profile + '-fresh')
      const fresh = await open(await unlock(page), id)
      await fresh.locator('.stage-open-button').filter({hasText:'Web chapter'}).click()
      await fresh.locator('[data-panel="texts"]').click()
      await fresh.locator('.tiptap').getByText('From Chromium').waitFor()
      await fresh.locator('.document-editor-view__back').click()
      await openResource(fresh, 'notes')
      await fresh.getByText('Chapter note', {exact:true}).waitFor()
      await fresh.locator('.note-card__header button').click()
      await page.locator('.note-content-editor[contenteditable=true]').fill('Revised chapter note')
      await page.locator('.note-form button[type=submit]').click()
      await fresh.getByText('Revised chapter note', {exact:true}).waitFor()
      if (fixture.startGame) {
        await page.locator('a[href="/cloud?section=game"]:visible').first().click()
        await fresh.getByTestId('start-game').click({timeout:8000})
        await fresh.getByTestId('cloud-game-coins').waitFor({timeout:8000}).catch(async () => { throw new Error(await fresh.innerText()) })
        await context.close()
        page = await launch(profile + '-game', { width: 1680, height: 980 })
        const reopened = await open(await unlock(page), id)
        await setRussianDarkAppearance()
        await reopened.getByTestId('cloud-project-back').waitFor()
        assert.equal(await reopened.getAttribute('data-project-id'), id)
        await page.locator('a[href="/cloud?section=game"]:visible').first().click()
        await page.waitForURL('**/cloud?section=game')
        await reopened.getByTestId('cloud-game-coins').waitFor()
        await capture('game')
        await reopened.locator('[data-game-tab="shop"]').click({timeout:8000})
        await reopened.getByTestId('game-shop').waitFor()
        await capture('shop')
        assert.equal(await reopened.getByTestId('start-game').count(), 0)
      }
    }
  } else if (fixture.preferences) {
    await unlock(page,true)
    const settings = async () => {
      await page.locator('a[href="/cloud?section=settings"]:visible').first().click()
      // The account controls move into the form once preferences have loaded.
      await page.locator('.settings-layout #settings-day-start').waitFor()
    }
    assert.equal(await page.getByTestId('cloud-account-lock').count(), 0)
    await settings()
    assert.equal(await page.locator('.cloud-sync-card__account strong').innerText(), 'Arthur')
    const refresh = page.getByTestId('cloud-account-refresh')
    const account = page.locator('section[aria-labelledby=web-account-heading]')
    const offline = route => route.fulfill({status:503, contentType:'application/json', body:'{}'})
    await page.route('**/api/v1/cloud/projects', offline)
    await refresh.click()
    await account.getByRole('alert').waitFor()
    await page.unroute('**/api/v1/cloud/projects', offline)
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/v1/cloud/projects') && r.ok()), refresh.click()])
    await account.getByRole('alert').waitFor({state:'hidden'})
    const journal = page.locator('section[aria-labelledby=diagnostics-title]')
    const actions = journal.locator('.diagnostic-actions button')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{
        writeText: async value => { window.diagnosticCopy = value },
      }})
    })
    await actions.nth(0).click()
    await journal.getByRole('status').waitFor()
    const copied = await page.evaluate(() => window.diagnosticCopy)
    assert.ok(!copied.includes('Arthur') && !copied.includes('correct horse'))
    const records = copied.trim().split('\n').map(line => JSON.parse(line))
    assert.ok(records.some(item => item.operation === 'load' && item.code === 'failed'))
    const download = page.waitForEvent('download')
    await actions.nth(1).click()
    const log = await download
    assert.equal(log.suggestedFilename(), 'worta-diagnostics.jsonl')
    const exported = (await readFile(await log.path(), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(exported.slice(1), records.slice(1))
    await actions.nth(2).click()
    await journal.locator('p').filter({hasText: /: 0 · 0/}).waitFor()
    assert.equal(await page.locator('.settings-message[role=status]').count(), 0)
    const primaryContext=context
    const peer=await launch(profile+'-preferences-peer')
    const peerContext=context
    context=primaryContext
    await unlock(peer)
    await peer.locator('a[href="/cloud?section=settings"]:visible').first().click()
    await peer.locator('#settings-infinite-project').check()
    const preferenceRoute = '**/sync/encrypted/preferences'
    let writes = 0, committed = 0
    const loseResponse = async route => {
      if (route.request().method() !== 'PUT') return route.continue()
      // First try never reaches the server. Second try loses only the reply.
      if (++writes === 2) committed = (await route.fetch()).status()
      await route.fulfill({status:503})
    }
    await peer.route(preferenceRoute, loseResponse)
    await peer.locator('.settings-actions button').click()
    await peer.locator('.settings-message[role=alert]').waitFor()
    assert.equal(await peer.locator('.settings-message[role=status]').count(),0)
    assert.equal(await peer.locator('#settings-infinite-project').isChecked(),true)
    await peer.locator('.settings-actions button').click()
    await peer.locator('.settings-message[role=status]').waitFor()
    assert.equal(writes,2)
    assert.equal(committed,200)
    await peer.unroute(preferenceRoute, loseResponse)
    await page.bringToFront()
    await page.locator('#settings-day-start').fill('04:30')
    await page.locator('#settings-motion').selectOption('reduced')
    await page.locator('#settings-theme').selectOption('dark')
    await page.locator('#settings-notification-time').fill('29')
    await page.locator('#settings-written-today').uncheck()
    await page.locator('#settings-game-mode').uncheck()
    await page.locator('#settings-global-streak').uncheck()
    const checkStalePreferences = async target => {
      const [rejected] = await Promise.all([
        target.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT'),
        target.locator('.settings-actions button').click(),
      ])
      assert.equal(rejected.status(), 409)
      await target.locator('.settings-message[role=alert]').waitFor()
      await target.locator('.settings-actions button:enabled').waitFor()
      assert.equal(await target.locator('.settings-message[role=status]').count(), 0)
    }
    await checkStalePreferences(page)
    assert.equal(await page.locator('#settings-infinite-project').isChecked(),true)
    assert.equal(await page.locator('#settings-day-start').inputValue(),'04:30')
    const saved = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
    await page.locator('.settings-actions button').click()
    const response = await saved
    assert.equal(response.status(),200)
    assert.deepEqual(Object.keys(response.request().postDataJSON()).sort(), ['object','revision'])
    await page.locator('.settings-message[role=status]').waitFor()
    await peer.bringToFront()
    await peer.locator('#settings-notification-time').fill('31')
    // The failed edit stays in the form until explicitly resubmitted.
    // The fresh profile below must still receive the confirmed value of 29.
    await checkStalePreferences(peer)
    assert.equal(await peer.locator('#settings-notification-time').inputValue(), '31')
    assert.equal(await peer.locator('#settings-day-start').inputValue(), '04:30')
    await peerContext.close()
    await page.bringToFront()
    for (const [language, title] of Object.entries({en:'Settings', es:'Configuración', de:'Einstellungen',
      fr:'Paramètres', pt_BR:'Configurações', ru:'Настройки'})) {
      const field = page.locator('#settings-language')
      if (await field.inputValue() !== language) {
        await field.selectOption(language)
        const stored = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
        await page.locator('.settings-actions button').click()
        assert.ok((await stored).ok())
      }
      await page.waitForFunction(title => document.title === title + ' · worta', title, {timeout:5000})
      await page.locator('a[href="/cloud?section=help"]:visible').first().focus()
      await page.keyboard.press('Control+h')
      const tree = page.locator('.help-tree button')
      await tree.first().waitFor()
      await page.keyboard.press('Control+f')
      assert.equal(await page.locator('#help-search-input').evaluate(el => el === document.activeElement), true)
      const sections = JSON.parse(await readFile(new URL('../src/i18n/generated/help/' + language + '.json', import.meta.url), 'utf8'))
      const flatten = items => items.flatMap(item => [item, ...flatten(item.children)])
      const topics = flatten(sections)
      assert.equal(await tree.count(), topics.length)
      for (const [index, topic] of topics.entries()) {
        await tree.nth(index).evaluate(button => button.click())
        const article = page.locator('.help-article[aria-labelledby="help-' + topic.key + '"]')
        await article.waitFor({ timeout: 3000 })
        const visible = await article.evaluate(node => ({
          title: node.querySelector('h2').textContent, text: node.querySelector('.help-article__body').innerText,
          overflow: node.scrollWidth - node.clientWidth,
        }))
        assert.equal(visible.title, topic.title)
        assert.ok(visible.text.trim().length > 0)
        assert.ok(visible.overflow <= 1, language + '/' + topic.key + ' overflow ' + visible.overflow)
        if (['mind_maps', 'project_notes', 'synchronization'].includes(topic.key)) {
          assert.match(visible.text, /Desktop/)
          assert.match(visible.text, /Web/)
        }
        if (topic.key === 'quick_start') assert.match(visible.text, /worta/)
      }
      await settings()
    }
    await context.close()
    page = await launch(profile + '-return', {width:390,height:844})
    await unlock(page)
    await settings()
    assert.equal(await page.locator('.cloud-sync-card__account strong').innerText(), 'Arthur')
    await page.getByTestId('cloud-account-refresh').scrollIntoViewIfNeeded()
    await capture('settings-mobile')
    assert.ok(await page.getByTestId('cloud-account-refresh').evaluate(el => el.getBoundingClientRect().right <= innerWidth))
    assert.equal(await page.locator('#settings-notification-time').inputValue(), '29')
    assert.equal(await page.locator('#settings-day-start').inputValue(), '04:30')
    assert.equal(await page.locator('#settings-motion').inputValue(), 'reduced')
    assert.equal(await page.locator('#settings-theme').inputValue(), 'dark')
    assert.equal(await page.locator('#settings-written-today').isChecked(), false)
    assert.equal(await page.locator('#settings-infinite-project').isChecked(), true)
    assert.equal(await page.locator('#settings-game-mode').isChecked(), false)
    assert.equal(await page.locator('#settings-global-streak').isChecked(), false)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await page.getByTestId('game-disabled').waitFor()
    assert.equal(await page.getByTestId('start-game').count(), 0)
    await settings()
    await page.locator('#settings-game-mode').waitFor()
    assert.ok(await page.locator('#main-content').evaluate(el => el.scrollWidth <= el.clientWidth))
    await page.getByTestId('cloud-account-lock').click()
    await page.waitForURL('**/login')
    await page.locator('[data-status="locked"]').waitFor()
    await page.getByTestId('cloud-account-logout').click()
    await page.locator('[data-status="logged_out"]').waitFor()
  } else if (fixture.folderRoundtrip) {
    let { card, id } = await createProject()
    await page.keyboard.press('Control+n')
    await page.locator('#project-name').fill('Сборник')
    await page.locator('#project-total').fill('10')
    await page.locator('.project-create-modal button[type=submit]').click()
    await returnFromNewProject(card, 'Сборник')
    await card.locator('[data-cloud-project-id]').getByText('Сборник',{exact:true}).waitFor()
    const first = await card.locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id')
    const last = await card.locator('[data-cloud-project-id]').last().getAttribute('data-cloud-project-id')
    assert.notEqual(first,last)
    const sort = card.locator('#project-sort')
    assert.deepEqual(await sort.locator('option').evaluateAll(options => options.map(o => o.value)),
      ['manual','progress','updated','deadline','name'])
    await sort.selectOption('updated')
    assert.equal(await card.locator('[data-cloud-project-id]').first().innerText().then(text => text.includes('Сборник')),true)
    await sort.selectOption('manual')
    const projectCount = card.locator('p.results-summary[aria-live=polite]')
    await projectCount.filter({hasText:/2$/}).waitFor()
    assert.equal(await card.locator('.web-projects__actions').count(), 0)
    assert.equal(await card.locator('article.project-card > button.project-card__link[aria-label]').count(), 2)
    await card.locator('#project-status-filter').selectOption('завершен')
    await projectCount.filter({hasText:/0$/}).waitFor()
    await card.getByRole('button', {name:/Сбросить фильтры|Reset filters/}).click({timeout:3000})
      .catch(async e => { throw new Error(await card.innerText(), {cause:e}) })
    assert.equal(await card.locator('[data-cloud-project-id]').count(),2)
    const receipt = page.waitForResponse(r => r.url().includes('/account/push?'))
    await card.locator('.project-card__drag-handle').last().dragTo(card.locator('.project-card').first(), {steps:12})
    assert.equal((await receipt).status(),200)
    await card.locator('.project-card__drag-handle:enabled').first().waitFor()
    assert.equal(await card.locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),last)
    // Both projects have equal progress and have no deadline. Equal values
    // must keep the new manual order even when switching sort and filter.
    for (const criterion of ['progress', 'deadline', 'manual']) {
      await sort.selectOption(criterion)
      await card.locator('#project-status-filter').selectOption('активен')
      assert.deepEqual(await card.locator('[data-cloud-project-id]').evaluateAll(
        tiles => tiles.map(tile => tile.dataset.cloudProjectId)), [last,first], criterion)
      await card.locator('#project-status-filter').selectOption('all')
    }
    const submitFolder = async name => {
      await page.locator('#folder-name').fill(name)
      await page.locator('.folder-dialog-form button[type=submit]').click()
      await card.locator('.project-folder__title').filter({hasText:name}).waitFor()
    }
    await card.locator('.project-folder__title').filter({hasText:'Проза'}).waitFor()
    const tile = () => card.locator(`[data-cloud-project-id="${id}"]`)
    await tile().click({button:'right'})
    await page.getByRole('menuitem').filter({hasText:'Проза'}).click()
    const folder = () => card.locator('.project-folder').filter({has:page.locator('.project-folder__delete')})
    await folder().locator('[data-cloud-project-id]').waitFor()
    await folder().locator('.project-folder__header button').nth(1).click()
    await submitFolder('Книги')
    await folder().locator('.project-folder__toggle').click()
    await tile().waitFor({state:'hidden'})
    await context.close()
    page = await launch(profile + '-folder')
    card = await unlock(page)
    await folder().getByText('Книги').waitFor()
    await folder().locator('[data-cloud-project-id]').waitFor()
    const unfiled = card.locator('[data-folder-id=""] .project-card__drag-handle')
    await card.locator('#project-status-filter').selectOption('активен')
    const writes = []
    const observe = r => { if (r.url().includes('/account/push?')) writes.push(r.url()) }
    page.on('request', observe)
    await unfiled.dispatchEvent('pointerdown', {pointerId:53, clientX:5, clientY:5, button:0})
    const target = folder().locator('.project-card')
    const point = await target.evaluate(el => {
      const box = el.getBoundingClientRect()
      return {pointerId:53, clientX:box.left + box.width/2, clientY:box.top + box.height/2}
    })
    await target.dispatchEvent('pointermove', point)
    await target.dispatchEvent('pointercancel', point)
    await target.dispatchEvent('pointerup', point)
    await unfiled.waitFor()
    const moved = page.waitForResponse(r => r.url().includes('/account/push?'))
    await unfiled.dragTo(folder().locator('.project-card'), {steps:12})
    assert.equal((await moved).status(),200)
    await folder().locator('[data-cloud-project-id]').nth(1).waitFor()
    page.off('request', observe)
    assert.equal(writes.length, 1)
    await card.locator('#project-status-filter').selectOption('all')
    assert.equal(await folder().locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),id)
    page.once('dialog', d => d.accept())
    await folder().locator('.project-folder__delete').click()
    await folder().waitFor({state:'detached'})
    await tile().waitFor()
    assert.equal(await card.locator('[data-cloud-project-id]').count(),2)
    assert.equal(await card.locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),id)
    const summary = card.locator('.workspace-summary--today strong')
    await summary.filter({hasText:/^0\D/}).waitFor()
    for (const [projectId, value, delta] of [[id, '30', '+20'], [first === id ? last : first, '5', '-5']]) {
      const detail = await open(card, projectId)
      await detail.locator('#progress-new-total').fill(value)
      await detail.locator('.progress-entry-form button[type=submit]').click()
      await detail.locator('.history-table tbody tr').filter({hasText:delta}).waitFor()
      await card.getByTestId('cloud-project-back').click()
      await summary.filter({hasText:/^20\D/}).waitFor({timeout:5000})
    }
    await card.getByTestId('new-folder').click()
    await page.locator('#folder-name').fill('Личная')
    const primaryContext = context
    const peer = await launch(profile + '-folder-peer')
    const peerContext = context
    context = primaryContext
    try {
      const peerCard = await unlock(peer)
      await peerCard.getByTestId('new-folder').click()
      await peer.locator('#folder-name').fill('Общая')
      await peer.locator('.folder-dialog-form button[type=submit]').click()
      await peerCard.locator('.project-folder__title').filter({hasText:'Общая'}).waitFor()
    } finally { await peerContext.close() }
    await page.bringToFront()
    await submitFolder('Личная')
    await context.close()
    page = await launch(profile + '-both-folders')
    card = await unlock(page)
    await card.locator('.project-folder__title').filter({hasText:'Личная'}).waitFor()
    assert.deepEqual(await card.locator('.project-folder__title').filter({hasText:/Общая|Личная/}).allInnerTexts(),
      ['Общая', 'Личная'])
    const renameFolder = async (target, name) => {
      await target.locator('.project-folder').filter({ hasText: name }).locator('.project-folder__header button').nth(1).click()
    }
    await renameFolder(card, 'Личная')
    const beforeRename = context
    const parallel = await launch(profile + '-folder-rename')
    const parallelContext = context
    context = beforeRename
    try {
      const shared = await unlock(parallel)
      await renameFolder(shared, 'Общая')
      await parallel.locator('#folder-name').fill('Издательство')
      await parallel.locator('.folder-dialog-form button[type=submit]').click()
      await shared.locator('.project-folder__title').filter({hasText:'Издательство'}).waitFor()
      await page.bringToFront()
      await submitFolder('Дневник')
      await card.locator('.project-folder__title').filter({hasText:'Издательство'}).waitFor()
      // The second profile still sees the previous name of this same folder.
      await parallel.bringToFront()
      await renameFolder(shared, 'Личная')
      // Later renames of the same live folder replace the earlier name.
      // Each profile starts from a different, stale revision.
      await parallel.locator('#folder-name').fill('Правка издателя')
      await parallel.locator('.folder-dialog-form button[type=submit]').click()
      await shared.locator('.project-folder__title').filter({hasText:'Правка издателя'}).waitFor()
      await parallel.locator('#folder-name').waitFor({state:'hidden'})
      await page.bringToFront()
      await renameFolder(card, 'Дневник')
      await submitFolder('Личный дневник')
      await page.locator('#folder-name').waitFor({state:'hidden'})
      const namedFolders = card.locator('.project-folder:not([data-folder-id=""]) .project-folder__title')
      assert.deepEqual(await namedFolders.allInnerTexts(), ['Издательство', 'Личный дневник'])
      // An unrelated rename must survive a move. A simultaneous move of
      // the same card must refresh its position without another write.
      await parallel.bringToFront()
      await renameFolder(shared, 'Издательство')
      await parallel.locator('#folder-name').fill('Издатель')
      await parallel.locator('.folder-dialog-form button[type=submit]').click()
      await shared.locator('.project-folder__title').filter({hasText:/^Издатель$/}).waitFor()
      const moveTo = async (browserPage, root, name) => {
        await browserPage.bringToFront()
        await root.locator(`[data-cloud-project-id="${id}"]`).click({button:'right'})
        await browserPage.locator('[role=menuitem][aria-haspopup=menu]').click()
        await browserPage.getByRole('menuitem').filter({hasText:name}).click()
      }
      const inDiary = root => root.locator('.project-folder').filter({hasText:'Личный дневник'}).locator(`[data-cloud-project-id="${id}"]`)
      await moveTo(page, card, 'Личный дневник')
      await inDiary(card).waitFor({timeout:5000})
      await card.locator('.project-folder__title').filter({hasText:/^Издатель$/}).waitFor()
      const staleWrites = []
      parallel.on('request', request => { if (request.url().includes('/account/push?')) staleWrites.push(request.url()) })
      await moveTo(parallel, shared, 'Издатель')
      await inDiary(shared).waitFor({timeout:5000})
      await shared.getByRole('alert').filter({hasText:/Структура проектов изменилась|The project layout changed/}).waitFor()
      assert.equal(staleWrites.length, 0)
      await page.bringToFront()
    } finally { await parallelContext.close() }
    const detail = await open(card, id)
    for (const [unit, previous, converted] of [['A4', '30', '1'], ['symbols', '1', '30']]) {
      await detail.getByTestId('edit-project').click()
      const total = page.locator('#edit-project-total')
      assert.equal(await total.isDisabled(), true)
      assert.equal(await total.inputValue(), previous)
      await page.locator('#edit-project-unit').selectOption(unit)
      assert.equal(await total.inputValue(), converted)
      page.once('dialog', dialog => dialog.accept())
      const saved = page.waitForResponse(r => r.url().includes('/workspace/push?'))
      await page.locator('button[form="project-edit-form"]').click()
      const response = await saved
      assert.equal(response.status(), 200)
      assert.deepEqual(response.request().postDataJSON().items.map(i => i.event.entity_type), ['project_metadata'])
      await total.waitFor({state:'hidden'})
      await detail.getByTestId('edit-project').click()
      assert.equal(await total.inputValue(), converted)
      await page.locator('.workspace-dialog-modal ion-footer button').first().click()
      await total.waitFor({state:'hidden'})
    }
    await detail.locator('.history-table tbody tr').filter({hasText:'+20'}).waitFor()
  } else if (fixture.completion) {
    const { card, id } = await createProject()
    const panel = await open(card, id)
    const game = () => page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await game()
    await panel.getByTestId('start-game').click()
    await panel.getByTestId('cloud-game-coins').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await panel.locator('#progress-new-total').fill('2000')
    await panel.locator('.progress-entry-form button[type=submit]').click()
    await panel.locator('.history-table tbody tr').first().waitFor()
    let stale, invalid, rollback
    await page.route('**/workspace/push?*', async route => {
      const url = new URL(route.request().url())
      url.searchParams.set('progress_parent', '11111111-1111-4111-8111-111111111111')
      stale = (await route.fetch({url:url.href})).status()
      const body = route.request().postDataJSON()
      body.items[1].event.project_id = 'other'
      invalid = (await route.fetch({postData:body})).status()
      const wrongCredit = route.request().postDataJSON()
      wrongCredit.items.at(-1).event.revision++
      rollback = (await route.fetch({postData:wrongCredit})).status()
      await route.continue()
    }, {times:1})
    page.once('dialog', dialog => dialog.accept())
    const pending = page.waitForResponse('**/workspace/push?*')
    await panel.getByTestId('complete-project').focus()
    await page.keyboard.press('Control+Shift+c')
    const response = await pending
    assert.deepEqual(response.request().postDataJSON().items.map(i => i.event.entity_type),
      ['project_metadata','project_game','account_game'])
    assert.deepEqual([stale, invalid, rollback, response.status()], [409,422,409,200])
    await panel.getByTestId('complete-project').waitFor({state:'detached'})
    await panel.locator('.progress-workspace .read-only-note').waitFor()
    assert.equal(await panel.locator('#progress-new-total').isDisabled(), true)
    assert.equal(await panel.locator('#progress-new-total').inputValue(), '2000')
    assert.equal(await panel.locator('.history-delete').first().isDisabled(), true)
    await game()
    // 500 from writing, level 2 and the streak, 300 for completion,
    // then 575 for crossing the 32,000 XP threshold at level 2.
    const expectedCoins = /1[,\s]?375/
    await panel.getByTestId('cloud-game-coins').filter({hasText:expectedCoins}).waitFor()
    const balance = await panel.getByTestId('cloud-game-coins').innerText()
    await context.close()
    page = await launch(profile + '-completion', {width:390,height:844})
    const fresh = await unlock(page)
    await game()
    await fresh.getByTestId('cloud-game-coins').filter({hasText:expectedCoins}).waitFor()
    assert.equal(await fresh.getByTestId('cloud-game-coins').innerText(), balance)
    await fresh.locator('[data-game-tab="growth"]').click()
    await fresh.locator('#growth-tab-specialization').click()
    const choices=fresh.locator('#growth-panel-specialization .feature-card')
    assert.equal(await choices.count(),5)
    await choices.nth(1).locator('button:enabled').click()
    const activation=page.waitForResponse(r=>r.url().includes('account/push?web_game_version=12'))
    await fresh.locator('.active-ability button:enabled').click()
    assert.equal((await activation).status(),200)
    await fresh.locator('.active-ability button:disabled').filter({hasText:/Эффект ожидает применения|Effect pending/}).waitFor()
    assert.equal(await choices.locator('button:disabled').count(),5)
    await fresh.locator('[data-game-tab="shop"]').click()
    const shop = fresh.getByTestId('game-shop')
    await shop.locator('.item-category[value="Парфюм"]').click()
    const fragrance = shop.locator('.item-details[value="My Dance"]')
    await fragrance.click()
    const purchase = page.locator('.purchase-confirm__actions button')
    await purchase.last().click()
    const loan = page.locator('.credit-confirm__card')
    await loan.waitFor()
    assert.equal((await loan.locator('dd').first().innerText()).replace(/[^0-9]/g,''), '96125')
    await loan.locator('button').first().click()
    await loan.waitFor({state:'detached'})
    await fragrance.click()
    await purchase.nth(1).click()
    const cart = fresh.locator('.shopping-cart')
    await page.locator('.purchase-confirm__actions').waitFor({state:'detached'})
    await shop.locator('.cart-trigger').click()
    const duration = cart.locator('.credit-term')
    await duration.click()
    if (process.env.WORTA_TEST_BROWSER === 'webkit') await duration.fill('7')
    else {
      await duration.selectText()
      await duration.press('7')
    }
    assert.equal(await duration.inputValue(), '7')
    await duration.press('Tab')
    assert.equal(await duration.inputValue(), '7')
    await cart.locator('.shopping-cart__actions button').last().click()
    await loan.waitFor()
    assert.match(await loan.locator('dd').nth(1).innerText(), /^7\D/)
    const issued = page.waitForResponse(r => r.url().includes('account/push?web_game_version=9'))
    await loan.locator('button').last().click()
    assert.equal((await issued).status(), 200)
    await cart.waitFor({state:'hidden'})
    await shop.locator('.cart-trigger strong').waitFor({state:'detached'})
    await context.close()
    page = await launch(profile + '-credit')
    const afterLoan = await unlock(page)
    await game()
    await afterLoan.getByTestId('cloud-game-coins').filter({hasText:/^0$/}).waitFor()
    await afterLoan.locator('.buff-list [data-effect-icon="perfume-1"]').waitFor()
    await afterLoan.locator('.buff-summary-card').first().waitFor()
    await afterLoan.locator('[data-game-tab="growth"]').click()
    await afterLoan.locator('#growth-tab-specialization').click()
    await afterLoan.locator('.feature-card--selected h3').filter({hasText:/Ритуалист|Ritualist/}).waitFor()
    await afterLoan.locator('.active-ability button:disabled').filter({hasText:/Эффект ожидает применения|Effect pending/}).waitFor()
    await afterLoan.locator('[data-game-tab="bank"]').click()
    await afterLoan.locator('.bank-products .product-card').waitFor()
    await afterLoan.locator('[data-game-tab="inventory"]').click()
    const inventory = afterLoan.getByTestId('cloud-game-inventory')
    await inventory.locator('.item-category[value="Парфюм"]').click()
    await inventory.locator('.item-card .count-badge').filter({hasText:'×1'}).waitFor()
    // No new game state is fetched between these two clock readings.
    await afterLoan.locator('[data-game-tab="growth"]').click()
    await afterLoan.locator('#growth-tab-specialization').click()
    const unselected = afterLoan.locator('#growth-panel-specialization .feature-card:not(.feature-card--selected) button')
    assert.equal(await unselected.first().isDisabled(), true)
    await page.clock.setFixedTime(new Date(Date.now()+14*86400000+2000))
    await unselected.first().and(page.locator(':enabled')).waitFor({timeout:4000})
    assert.equal(await afterLoan.locator('.active-ability button').isDisabled(), true)
  } else if (fixture.streakRoundtrip) {
    const { card, id } = await createProject()
    const initialBadge = card.locator(`[data-cloud-project-id="${id}"] .project-card__streak.streak-badge--inactive`)
    assert.equal(await initialBadge.locator('strong').innerText(), '0')
    const panel = await open(card, id)
    assert.equal(await panel.locator('.detail-streak--entity.streak-badge--inactive strong').innerText(), '0')
    const game = () => page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await game()
    await panel.getByTestId('start-game').click()
    await panel.getByTestId('cloud-game-coins').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await card.locator(`[data-project-id="${id}"] [data-testid="cloud-project-back"]`).waitFor()
    const record = async (value, count, credits) => {
      await panel.locator('#progress-new-total').fill(value)
      const pending = page.waitForRequest('**/workspace/push?*')
      await panel.locator('.progress-entry-form button[type=submit]').click()
      const batch = (await pending).postDataJSON().items
      assert.equal(batch.filter(item => item.event.entity_type === 'account_game').length, credits)
      await panel.locator('.history-table tbody tr').nth(count - 1).waitFor({timeout:8000})
    }
    // An invalid final revision must roll back even the progress and writing reward.
    let rejected
    await page.route('**/workspace/push?*', async route => {
      const body = route.request().postDataJSON()
      body.items.at(-1).event.revision++
      const response = await route.fetch({ postData: body })
      rejected = response.status()
      await route.continue()
    }, { times: 1 })
    await record('2000', 1, 2)
    const metric = key => panel.locator(`[data-metric="${key}"] dd`).innerText()
    // Completing today's personal goal earns the project's first day as well.
    assert.equal(await metric('current_streak'), '1')
    assert.equal(await metric('max_streak'), '1')
    assert.equal(await metric('freezes_used'), '0')
    assert.ok(Number(await metric('days_since_start')) >= 1)
    assert.equal(rejected, 409)
    await page.locator('.sidebar-global-streak strong').filter({hasText:'1'}).waitFor()
    await record('2100', 2, 1)
    const toggleGame = async enabled => {
      await page.locator('a[href="/cloud?section=settings"]:visible').first().click()
      // Earned rewards can cover the switch until dismissed.
      const notices = page.locator('.notification-stack .notification--success button')
      while (await notices.count()) await notices.first().click()
      await page.locator('#settings-game-mode').setChecked(enabled)
      await page.locator('.settings-actions button').click()
      await page.locator('.settings-message[role=status]').waitFor()
    }
    await toggleGame(false)
    await game()
    await card.getByTestId('game-disabled').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await record('2200', 3, 0)
    await toggleGame(true)
    await game()
    await card.getByTestId('cloud-game-coins').filter({hasText:'510'}).waitFor()
    await context.close()
    page = await launch(profile + '-streak', {width:390,height:844})
    const fresh = await unlock(page)
    const ring = fresh.locator('.project-card .progress-ring')
    await ring.waitFor()
    assert.match(await ring.getAttribute('aria-label'), /100(?:[.,]0)?%/)
    await game()
    await fresh.getByTestId('cloud-game-coins').filter({hasText:'510'}).waitFor()
    assert.equal(await page.locator('.sidebar-global-streak strong').textContent(), '1')
    assert.equal(await fresh.locator('.active-game-panel .streak-badge').count(), 0)
    assert.equal(await fresh.getByTestId('cloud-game-rewards').count(), 0)
    await page.locator('a[href="/cloud"]:visible').first().click()
    await fresh.getByTestId('new-project').click()
    await page.locator('#project-name').fill('Продолжение')
    const freeze = page.locator('#project-auto-freeze')
    await freeze.uncheck()
    await page.locator('#project-streak-enabled').uncheck()
    await freeze.waitFor({state:'detached'})
    await page.locator('#project-streak-enabled').check()
    assert.equal(await freeze.isChecked(), false)
    await page.locator('.project-create-modal button[type=submit]').click()
    await (await phoneActions(fresh)).getByTestId('edit-project').click()
    assert.equal(await page.locator('#edit-project-auto-freeze').isChecked(), false)
    assert.equal(await page.locator('#edit-project-streak-enabled').isChecked(), true)
  } else if (fixture.stageConflict) {
    const { card, id } = await createProject()
    const first = await open(card, id)
    await first.getByTestId('create-stage').first().click()
    await page.locator('#stage-name').fill('Глава')
    const save = window => window.locator('button[form="stage-form"]')
    await save(page).click()
    await save(page).waitFor({state:'hidden'})
    await page.setViewportSize({width:390,height:700})
    await first.locator('.stage-open-button').filter({hasText:'Глава'}).click()
    await first.getByTestId('cloud-project-notes-select').waitFor()
    assert.equal(await first.evaluate(el => el.closest('.app-main').scrollTop), 0)
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), 'cloud-project-notes-select')
    await (await phoneActions(first)).getByTestId('edit-stage').click()
    await page.locator('#stage-name').fill('Первая глава')
    const original = context
    const peer = await launch(profile + '-stage-peer')
    const peerContext = context
    context = original
    try {
      const second = await open(await unlock(peer), id)
      await second.locator('.stage-open-button').first().click()
      // The first browser edits the name, the other browser edits the goal.
      // Reverse the order on the second save, preserving both fields.
      let head
      const savePeerGoal = async goal => {
        await peer.bringToFront()
        await second.getByTestId('edit-stage').first().click()
        await peer.locator('#stage-goal').fill(goal)
        head = await saveMerged(save(peer), goal, head)
      }
      await savePeerGoal('12300')
      await page.bringToFront()
      head = await saveMerged(save(page), 'Первая глава', head)
      await (await phoneActions(first)).getByTestId('edit-stage').click()
      assert.equal(await page.locator('#stage-goal').inputValue(), '12300')
      assert.equal(await page.locator('#stage-name').inputValue(), 'Первая глава')
      await savePeerGoal('14500')
      await second.getByTestId('edit-stage').first().click()
      assert.equal(await peer.locator('#stage-goal').inputValue(), '14500')
      assert.equal(await peer.locator('#stage-name').inputValue(), 'Первая глава')
      const modal = peer.locator('.workspace-stage-modal.show-modal')
      await modal.locator('.workspace-dialog-close').click()
      await modal.waitFor({state:'hidden'})
      // Competing progress changes still prohibit a stale stage write.
      await second.locator('#progress-new-total').fill('42')
      await second.locator('.progress-entry-form button[type=submit]').click()
      await second.locator('.history-table tbody tr').waitFor()
      await page.bringToFront()
      await page.locator('#stage-name').fill('Несохранённое')
      let staleWrites = 0
      page.on('request', request => { if (request.url().includes('/workspace/push?')) staleWrites++ })
      await save(page).click()
      await page.locator('#stage-form .workspace-form-error[role=alert] p').waitFor()
      assert.equal(staleWrites, 0)
      assert.equal(await page.locator('#stage-name').inputValue(), 'Несохранённое')
    } finally { await peerContext.close() }
  } else if (fixture.planConflict) {
    const { card, id } = await createProject()
    const first = await open(card, id)
    await first.getByTestId('edit-project').click()
    const form = page.locator('#project-edit-form')
    await form.locator('#edit-project-name').fill('Версия автора')
    const original = context
    const peer = await launch(profile + '-settings-peer')
    const peerContext = context
    context = original
    try {
      const second = await open(await unlock(peer), id)
      const save = window => window.locator('button[form="project-edit-form"]')
      let head
      for (const [goal, name] of [['62000', 'Версия автора'], ['64000', 'После проверки']]) {
        await peer.bringToFront()
        await second.getByTestId('edit-project').click()
        await peer.locator('#edit-project-goal').fill(goal)
        head = await saveMerged(save(peer), goal, head)
        await page.bringToFront()
        await form.locator('#edit-project-name').fill(name)
        head = await saveMerged(save(page), name, head)
        await first.getByTestId('edit-project').click()
        assert.equal(await form.locator('#edit-project-goal').inputValue(), goal)
        assert.equal(await form.locator('#edit-project-name').inputValue(), name)
      }
    } finally { await peerContext.close() }
  } else if (fixture.shopRoundtrip) {
    const { card, id } = await createProject()
    const panel = await open(card, id)
    const game = () => page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await game()
    await panel.getByTestId('cloud-game-coins').waitFor()
    // With only global tracking disabled, meeting the same goal still earns
    // the writing reward and level bonus, without the global streak bonus.
    await page.locator('a[href="/cloud?section=settings"]:visible').first().click()
    await page.getByTestId('choose-sync-projects').click()
    const dialog = page.locator('dialog.sync-selection')
    await dialog.waitFor()
    await dialog.getByTestId('sync-capacity').filter({ hasText: '19' }).waitFor()
    const projectStatus = page.locator('.cloud-sync-card__projects .cloud-project')
    const choice = projectStatus.getByTestId('project-sync-toggle')
    await page.waitForFunction(() => document.querySelector('[data-testid="project-sync-toggle"]:checked:enabled'))
    const viewport = page.viewportSize()
    await capture(process.env.WORTA_TEST_BROWSER + '-select-wide')
    await page.setViewportSize({width:390,height:844})
    await capture(process.env.WORTA_TEST_BROWSER + '-select-narrow')
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth))
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    await page.setViewportSize(viewport)
    const quotaUrl = '**/api/v1/cloud/projects'
    await page.route(quotaUrl, route => route.fulfill({ status: 503 }))
    await page.getByTestId('choose-sync-projects').click()
    await dialog.getByRole('alert').waitFor()
    assert.equal(await choice.count(), 0)
    assert.ok(!(await dialog.getByTestId('sync-capacity').innerText()).includes('19'))
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    await page.unroute(quotaUrl)
    await page.getByTestId('choose-sync-projects').click()
    await dialog.getByTestId('sync-capacity').filter({ hasText: '19' }).waitFor()
    for (const enabled of [false, true]) {
      const confirmed = page.waitForResponse(response => response.url().includes('/project-pauses?') && response.ok())
      await choice.click()
      await confirmed
      await page.waitForFunction(expected => {
        const input = document.querySelector('[data-testid="project-sync-toggle"]')
        return input && !input.disabled && input.checked === expected
      }, enabled)
    }
    await projectStatus.locator('details > summary').first().click()
    await projectStatus.locator('[data-metadata-state="active"]').waitFor()
    assert.equal(await projectStatus.locator('div > strong').first().innerText(), fixture.expectedProjectName)
    assert.ok((await projectStatus.locator('small').first().innerText()).includes(id))
    await projectStatus.locator('summary').last().click()
    await projectStatus.locator('dd').filter({hasText:fixture.expectedProjectName}).waitFor()
    const historyUrl = '**/api/v3/recovery/encrypted/history?*'
    await page.route(historyUrl, route => route.fulfill({ status: 503 }))
    await projectStatus.locator('.metadata-authority > button').click()
    await projectStatus.locator('[data-metadata-state="blocked"]').waitFor()
    assert.ok(!(await projectStatus.innerText()).includes(fixture.expectedProjectName))
    await page.unroute(historyUrl)
    await projectStatus.locator('.metadata-authority > button').click()
    await projectStatus.locator('[data-metadata-state="active"]').waitFor()
    assert.equal(await projectStatus.locator('div > strong').first().innerText(), fixture.expectedProjectName)
    await dialog.locator('header button').click()
    await page.locator('#settings-global-streak').uncheck()
    await page.locator('.settings-actions button').click()
    await page.locator('.settings-message[role=status]').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await card.locator(`[data-project-id="${id}"] [data-testid="cloud-project-back"]`).waitFor()
    await panel.locator('#progress-new-total').fill('2000')
    await panel.locator('.progress-entry-form button[type=submit]').click()
    await panel.locator('.history-table tbody tr').waitFor()
    await game()
    const coins = card.getByTestId('cloud-game-coins')
    // 200 for writing and 250 for reaching level two.
    await coins.filter({ hasText: /^450$/ }).waitFor()
    const balance = async () => Number((await coins.innerText()).replace(/\s/g, '').replace(',', '.'))
    assert.equal(await balance(), 450)
    assert.equal(await panel.getByTestId('cloud-account-streak').count(), 0)
    assert.equal(await panel.locator('.overview progress').count(), 3)
    assert.equal(await panel.getByTestId('cloud-game-level').innerText(), '2')
    assert.equal(await panel.locator('.overview .freeze-panel button').isDisabled(), true)
    await panel.locator('[data-game-tab="growth"]').click()
    const growth = panel.locator('#game-panel-growth[role=tabpanel]')
    assert.equal(await growth.getAttribute('aria-labelledby'), 'game-tab-growth')
    // WebKit on macOS includes buttons in sequential focus navigation with Option+Tab.
    await panel.locator('[data-game-tab="growth"]').focus()
    await page.keyboard.press(process.env.WORTA_TEST_BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab')
    assert.equal(await panel.locator('[data-game-tab="cabinet"]').evaluate(el => el === document.activeElement), true)
    await page.keyboard.press(process.env.WORTA_TEST_BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab')
    assert.equal(await panel.locator('[data-game-tab="awards"]').evaluate(el => el === document.activeElement), true)
    await page.keyboard.press(process.env.WORTA_TEST_BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab')
    assert.equal(await panel.locator('[data-game-tab="bank"]').evaluate(el => el === document.activeElement), true)
    // The stat shortcuts between tabs and panel now open details by keyboard.
    const shortcuts = panel.locator('.character-quick-stats button')
    assert.equal(await shortcuts.count(), 5)
    for (const shortcut of await shortcuts.all()) {
      await page.keyboard.press(process.env.WORTA_TEST_BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab')
      assert.equal(await shortcut.evaluate(el => el === document.activeElement), true)
    }
    await page.keyboard.press('Enter')
    await panel.locator('.game-detail[open]').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await shortcuts.last().evaluate(el => el === document.activeElement), true)
    await page.keyboard.press('Tab')
    assert.equal(await growth.evaluate(el => el === document.activeElement), true)
    await panel.locator('#growth-panel-inspiration button:disabled').nth(1).waitFor()
    await panel.locator('#growth-tab-skills').click()
    await panel.locator('#growth-panel-skills').waitFor()
    assert.equal(await panel.locator('#growth-panel-skills .notice strong').innerText(), '2')
    const skills = panel.locator('#growth-panel-skills .feature-card')
    await skills.first().locator('button:enabled').waitFor()
    const skillEndpoint = '**/account/push?web_game_version=3*'
    const rejectSkill = route => route.fulfill({ status: 503 })
    await page.route(skillEndpoint, rejectSkill)
    const refreshGame = panel.locator('[role=alert] button')
    await skills.first().locator('button').click()
    await refreshGame.waitFor()
    assert.equal(await panel.locator('#growth-panel-skills button:disabled').count(), 3)
    await page.unroute(skillEndpoint, rejectSkill)
    await refreshGame.click()
    await panel.locator('#growth-panel-inspiration').waitFor()
    await panel.locator('#growth-tab-skills').click()
    await skills.first().locator('button:enabled').waitFor()
    assert.equal(await panel.locator('#growth-panel-skills .notice strong').innerText(), '2')
    await page.evaluate(() => {
      const original = window.fetch
      window.fetch = async (...args) => {
        const response = await original(...args)
        if (response.ok && response.url.includes('account/push?web_game_version=3')) {
          window.fetch = original
          throw new TypeError('Skill response lost')
        }
        return response
      }
    })
    const spent = page.waitForResponse(r => r.url().includes('account/push?web_game_version=3'))
    await skills.first().locator('button').click()
    assert.ok((await spent).ok())
    await refreshGame.waitFor()
    assert.equal(await panel.locator('#growth-panel-skills button:disabled').count(), 3)
    await refreshGame.click()
    await panel.locator('#growth-panel-inspiration').waitFor()
    await panel.locator('#growth-tab-skills').click()
    await skills.first().locator('.skill-level').filter({hasText:/^1$/}).waitFor()
    assert.equal(await panel.locator('#growth-panel-skills .notice strong').innerText(), '1')
    await panel.locator('#growth-panel-skills summary').click()
    assert.equal(await panel.locator('#growth-panel-skills dd:visible').count(), 3)
    await panel.locator('[data-game-tab="overview"]').click()
    await panel.locator('[data-game-tab="shop"]').click()
    const shop = panel.getByTestId('game-shop')
    const buy = shop.locator('.item-details')
    const potion = shop.locator('.item-card').first()
    const russian = await page.evaluate(() => document.documentElement.lang.startsWith('ru'))
    assert.equal(await potion.locator('.game-tile-name').innerText(), russian ? 'Микро зелье здоровья' : 'Micro health potion')
    assert.equal(await potion.locator('[data-art="health-micro"]').count(), 1)
    await buy.first().click()
    assert.equal(await shop.locator('.item-description').innerText(), russian ? 'Восстанавливает здоровье на 5 единиц' : 'Restores health by 5 units')
    assert.equal(await shop.locator('.item-effect').innerText(), russian ? 'Восстанавливает здоровье' : 'Restores health')
    const modal = page.locator('.purchase-confirm__actions')
    await modal.locator('button').first().click()
    await modal.waitFor({state:'hidden'})
    assert.equal(await balance(), 450)
    assert.equal(await panel.getByTestId('cloud-account-streak').count(), 0)
    await buy.first().click()
    await modal.locator('button').nth(1).click()
    await modal.waitFor({state:'hidden'})
    await buy.nth(1).click()
    await modal.locator('button').last().click({modifiers:['Shift']})
    await shop.locator('.cart-trigger').click()
    const cart = panel.locator('.shopping-cart')
    assert.equal(await cart.locator('li').count(), 2)
    await capture('cart')
    await page.setViewportSize({width:390,height:844})
    await page.locator('.mobile-navigation').waitFor({state:'visible'})
    await capture('mobile-cart')
    const mobileCart = await cart.evaluate(el => {
      const box = el.getBoundingClientRect()
      const nav = document.querySelector('.mobile-navigation').getBoundingClientRect()
      const notification = document.querySelector('.notification-stack')?.getBoundingClientRect()
      return { top:box.top, right:box.right, bottom:box.bottom, left:box.left,
        nav:nav.top, width:innerWidth, notifications:notification?.bottom ?? 0 }
    })
    assert.ok(mobileCart.bottom <= mobileCart.nav && mobileCart.right <= mobileCart.width &&
      mobileCart.left >= 0 && mobileCart.notifications <= mobileCart.top, JSON.stringify(mobileCart))
    await page.setViewportSize({width:1920,height:980})
    await cart.locator('.shopping-cart__actions button').last().click()
    await cart.waitFor({state:'hidden'})
    await coins.filter({hasText:'363'}).waitFor()
    await buy.first().click()
    await modal.locator('button').last().click()
    await coins.filter({hasText:'334'}).waitFor()
    await panel.locator('[data-game-tab="inventory"]').click()
    const inventory = panel.getByTestId('cloud-game-inventory')
    await inventory.locator('.count-badge').filter({hasText:'×2'}).waitFor()
    await inventory.locator('.item-details').first().click()
    await inventory.locator('[data-action="sell"]').click()
    await inventory.locator('[data-action="confirm-sale"]').click()
    await coins.filter({hasText:/355[.,]8/}).waitFor()
    const categories = inventory.locator('.item-category')
    assert.deepEqual(await categories.evaluateAll(options => options.map(o => o.value)),
      ['Все', 'Зелья', 'Предметы', 'Парфюм'])
    const savedFilter = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
    await inventory.locator('.item-category[value="Парфюм"]').click()
    await inventory.locator('.empty-copy').waitFor()
    assert.ok((await savedFilter).ok())
    await panel.locator('[data-game-tab="awards"]').click()
    await panel.locator('.award-create').click()
    const palette = panel.locator('.award-palette button')
    assert.equal(await palette.count(), 33)
    const checkSelection = async icon => {
      const selected = panel.locator('.award-palette button[aria-pressed=true]')
      assert.equal(await selected.count(), 1)
      assert.equal(await selected.locator(`[data-art="${icon}"]`).count(), 1)
      const selection = await selected.evaluate(button => ({
        border: getComputedStyle(button).borderColor,
        before: getComputedStyle(button, '::before').content,
        after: getComputedStyle(button, '::after').content,
      }))
      assert.equal(selection.before, 'none')
      assert.equal(selection.after, 'none')
      assert.notEqual(selection.border, await panel.locator('.award-palette button[aria-pressed=false]')
        .first().evaluate(button => getComputedStyle(button).borderColor))
    }
    assert.equal(await palette.first().locator('[data-art=cup]').count(), 1)
    await checkSelection('cup')
    await panel.locator('.award-form input').first().fill('Ужин')
    await palette.filter({has:page.locator('[data-art=pizza]')}).click()
    await checkSelection('pizza')
    const awardSaved = page.waitForResponse(r => r.url().includes('account/push?web_game_version=7'))
    await panel.locator('.award-form [type=submit]').click()
    assert.ok((await awardSaved).ok())
    const dinner = panel.locator('.award-card').filter({hasText:'Ужин'})
    await dinner.locator('[data-art=pizza]').waitFor()
    await panel.locator('[data-game-tab="overview"]').click()
    await panel.locator('[data-game-tab="awards"]').click()
    await dinner.locator('[data-art=pizza]').waitFor()
    await context.close()
    page = await launch(profile + '-shop', {width:390,height:844})
    const fresh = await unlock(page)
    await game()
    await fresh.locator('[data-game-tab="overview"]').click()
    await fresh.getByTestId('cloud-game-coins').filter({hasText:/^355[.,]8$/}).waitFor()
    await fresh.locator('[data-game-tab="growth"]').click()
    await fresh.locator('#growth-tab-skills').click()
    await fresh.getByTestId('cloud-game-coins').filter({hasText:/^355[.,]8$/}).waitFor()
    assert.equal(await fresh.locator('#growth-panel-skills .notice strong').innerText(), '1')
    assert.equal(await fresh.locator('#growth-panel-skills .skill-level').first().innerText(), '1')
    await fresh.locator('[data-game-tab="inventory"]').click()
    const restored = fresh.getByTestId('cloud-game-inventory')
    await restored.locator('.empty-copy').waitFor()
    assert.ok(await fresh.locator('.game-tabs').evaluate(el => {
      const box = el.getBoundingClientRect()
      return box.left >= -1 && box.right <= innerWidth + 1 && el.scrollWidth >= el.clientWidth
    }))
    assert.equal(await restored.locator('.item-category[aria-pressed=true]').getAttribute('value'), 'Парфюм')
    await restored.locator('.item-category[value="Зелья"]').click()
    await fresh.locator('.count-badge').nth(1).waitFor()
    assert.deepEqual(await fresh.locator('.count-badge').allTextContents(), ['×1', '×1'])
    // The award is encrypted account data. Its illustration is a browser preference.
    await fresh.locator('[data-game-tab="awards"]').click()
    await fresh.locator('.award-card').filter({hasText:'Ужин'}).locator('[data-art=cup]').waitFor()
  } else if (fixture.clearDocument) {
    const { card, id } = await createProject()
    const panel = await open(card, id)
    await panel.locator('[data-panel="texts"]').click()
    const editor = panel.locator('.tiptap')
    const record = panel.locator('.document-editor-view__actions button').first()
    await editor.waitFor()
    assert.equal(await record.isDisabled(), true)
    for (const text of ['глава', '']) {
      await editor.click()
      if (text) await page.keyboard.insertText(text)
      else {
        await page.keyboard.press('ControlOrMeta+a')
        await page.keyboard.press('Backspace')
      }
      await panel.locator('.document-editor-view__actions button:enabled').first().waitFor()
      const pushed = page.waitForResponse(r => r.url().includes('progress_version=1') && r.request().method() === 'POST' && r.ok())
      await Promise.all([record.click(), pushed]).catch(async cause => {
        throw new Error('Document length ' + text.length + ' ' + await panel.innerText(), {cause})
      })
      await panel.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Запись прогресса добавлена|Progress recording added/}).waitFor()
      assert.equal(await record.isDisabled(), true)
    }
    const primary = context
    const writer = await launch(profile + '-document-peer')
    const peerContext = context
    context = primary
    try {
      const other = await open(await unlock(writer), id)
      await other.locator('[data-panel="texts"]').click()
      let previous
      const saveDocument = async (target, text) => {
        const [response] = await Promise.all([
          target.page().waitForResponse(r => r.url().includes('/workspace/push?') && r.request().method() === 'POST'),
          target.locator('.tiptap').fill(text),
        ])
        previous = checkMergedEvent(response, text, previous)
        assert.equal(previous.entity_type, 'document')
        await target.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Сохранено|Saved/}).waitFor()
        assert.equal(await target.locator('.tiptap').innerText(), text)
      }
      // A newer change to the same manuscript advances its authenticated head.
      await saveDocument(other, 'Первая версия')
      await saveDocument(panel, 'Мой черновик')
      await saveDocument(other, 'Вторая версия')

      // Hold the first preflight until a later remote edit is confirmed. An
      // older draft stays in the editor and cannot overwrite the remote head.
      const resume = Promise.withResolvers()
      const writes = []
      const track = request => { if (request.url().includes('/workspace/push?')) writes.push(request.method()) }
      page.on('request', track)
      await page.route('**/api/**', async route => {
        await resume.promise
        await route.continue()
      }, { times: 1 })
      try {
        const [request] = await Promise.all([
          page.waitForRequest('**/api/**'),
          editor.fill('Моя рукопись'),
        ])
        assert.equal(request.method(), 'GET')
        await saveDocument(other, 'Новая правка')
      } finally {
        resume.resolve()
      }
      await panel.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Не удалось|Failed|Could not/i}).waitFor()
      page.off('request', track)
      assert.deepEqual(writes, [])
      assert.equal(await editor.innerText(), 'Моя рукопись')
      await saveDocument(panel, 'Моя исправленная рукопись')
    } finally { await peerContext.close() }
    await page.bringToFront()
    const help = page.locator('a[href="/cloud?section=help"]:visible').first()
    await page.route('**/workspace/push?*', route => route.fulfill({ status: 503 }), { times: 1 })
    await editor.fill('Черновик перед переходом')
    await help.click()
    await panel.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Не удалось|Failed|Could not/i}).waitFor()
    assert.equal(await editor.innerText(), 'Черновик перед переходом')
    const revisedDraft = 'Черновик с правкой после ошибки'
    await editor.fill(revisedDraft)
    await help.click()
    await page.waitForURL('**/cloud?section=help')
    await page.goBack()
    assert.equal((await editor.innerText()).trim(), revisedDraft)
    await page.goForward()
    await page.waitForURL('**/cloud?section=help')
    await context.close()
    page = await launch(profile + '-cleared', {width:390,height:844})
    const fresh = await open(await unlock(page), id)
    const row = fresh.locator('.history-table tr').filter({has:fresh.page().locator('.negative-value')})
    assert.equal(await row.locator('.negative-value').innerText(), '-5')
    assert.equal(await row.locator('td').nth(2).innerText(), '0')
    await fresh.locator('[data-panel="texts"]').click()
    const reopened = fresh.locator('.tiptap')
    assert.equal((await reopened.innerText()).trim(), revisedDraft)
    await reopened.click()
    await page.keyboard.press('ControlOrMeta+a')
    const draft = 'Длинная рукопись. '.repeat(400)
    await page.keyboard.insertText(draft)
    await fresh.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Сохранено|Saved/}).waitFor()
    await page.keyboard.press('ArrowLeft')
    await page.waitForFunction(() => window.getSelection()?.anchorOffset > 1000)
    const caret = await page.evaluate(() => window.getSelection().anchorOffset)
    const viewport = fresh.locator('.nf-document-editor__viewport')
    const scroll = await viewport.evaluate(el => { el.scrollTop = 353; return el.scrollTop })
    assert.ok(scroll > 300)
    // The shared editor saves the view while it is open, before Escape or pagehide.
    await page.waitForFunction(({scroll, caret}) => Object.keys(localStorage).some(key => {
      if (!key.startsWith('worta:editor-view:')) return false
      const view = JSON.parse(localStorage.getItem(key))
      return view.selection === caret + 1 && Math.abs(view.scrollTop - scroll) < 2
        && Object.keys(view).sort().join(',') === 'scrollTop,selection,typewriterMode,version,zoom'
    }), { scroll, caret }, { timeout: 4000 })
    await page.keyboard.press('Escape')
    await fresh.locator('[data-panel="texts"]').click()
    await reopened.waitFor()
    const waitForView = timeout => page.waitForFunction(({scroll, caret}) => {
      const current = document.querySelector('.nf-document-editor__viewport')
      return current && Math.abs(current.scrollTop - scroll) < 2 && window.getSelection()?.anchorOffset === caret
    }, {scroll, caret}, { timeout }).catch(async cause => {
      throw new Error(JSON.stringify({scroll, caret, actualScroll: await viewport.evaluate(el => el.scrollTop),
        actualCaret:await page.evaluate(() => window.getSelection()?.anchorOffset)}), {cause})
    })
    await waitForView(4000)
    await reloadEditor(page)
    await open(await unlock(page), id)
    await fresh.locator('[data-panel="texts"]').click()
    await waitForView()
    await fresh.locator('.document-editor-view__zoom button').last().click()
    await fresh.locator('.document-editor-view__typewriter-toggle').click()
    await page.keyboard.press('Escape')
    await fresh.locator('[data-panel="texts"]').waitFor()
    const savedView = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter(key => key.startsWith('worta:editor-view:'))
      return keys.map(key => JSON.parse(localStorage.getItem(key)))
    })
    assert.equal(savedView.length, 1)
    assert.deepEqual(Object.keys(savedView[0]).sort(), ['scrollTop','selection','typewriterMode','version','zoom'])
    assert.equal(savedView[0].zoom, 110)
    assert.equal(savedView[0].typewriterMode, true)
    await context.close()
    page = await launch(profile + '-cleared', {width:390,height:844})
    const restored = await open(await unlock(page), id)
    await restored.locator('[data-panel="texts"]').click()
    await restored.locator('.tiptap').waitFor()
    await restored.locator('.document-editor-view__zoom').getByText('110%').waitFor()
    assert.equal(await restored.locator('.document-editor-view__typewriter-toggle').getAttribute('aria-pressed'), 'true')
    await page.waitForFunction(offset => window.getSelection()?.anchorOffset === offset, caret)
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await restored.locator('.document-editor-view__actions [aria-live]').filter({hasText:/Сохранено|Saved/}).waitFor()
    assert.equal((await restored.locator('.tiptap').innerText()).trim(), '')
  } else if (fixture.progressRoundtrip) {
    let { card, id } = await createProject()
    const tile = card.locator(`[data-cloud-project-id="${id}"]`)
    for (const [action, expected] of [[/^В архив$|^To the archive$/i, /В архиве|In the archive/i], [/Вернуть в активные|Return to active/i, /Активен|Active/i]]) {
      await tile.click({button:'right'})
      assert.equal(await page.getByRole('menuitem', {name:/^(Удалить|Delete)$/}).isDisabled(), true)
      await page.getByRole('menuitem', {name:action}).click()
      await tile.locator('.project-card__status').filter({hasText:expected}).waitFor()
      assert.equal(await card.getByTestId('cloud-project-read').count(), 0)
    }
    await card.locator(`[data-cloud-project-id="${id}"]`).click({button:'right'})
    await page.getByRole('menuitem', {name:/Изменить|Edit/i}).click()
    let panel = card.getByTestId('cloud-project-read')
    const edit = page.locator('#project-edit-form')
    await edit.waitFor()
    await edit.locator('.cover-editor__thumbnail').waitFor()
    await capture('edit-project')
    assert.equal(await edit.locator('#edit-project-total').inputValue(), '4')
    assert.equal(await edit.locator('#edit-project-auto-freeze').isChecked(), false)
    await edit.locator('#edit-project-auto-freeze').check()
    await edit.locator('#edit-project-goal').fill('51000')
    await edit.locator('#edit-project-total').fill('7')
    let staleBalance, wrongOwner
    await page.route('**/workspace/push?*', async route => {
      const url = new URL(route.request().url())
      url.searchParams.set('progress_parent', '11111111-1111-4111-8111-111111111111')
      staleBalance = (await route.fetch({url:url.href})).status()
      const body = route.request().postDataJSON()
      if (body.items[1]) {
        body.items[1].event.project_id = 'other'
        wrongOwner = (await route.fetch({postData:body})).status()
      }
      await route.continue()
    }, {times:1})
    const update = page.waitForResponse('**/workspace/push?*')
    await page.locator('button[form="project-edit-form"]').click()
    const edited = await update
    assert.deepEqual(edited.request().postDataJSON().items.map(i => i.event.entity_type), ['project_metadata','progress'])
    assert.deepEqual([staleBalance, wrongOwner, edited.status()], [409,422,200])
    await edit.waitFor({state:'hidden'})
    await page.keyboard.press('Control+e')
    await edit.waitFor()
    assert.equal(await edit.locator('#edit-project-auto-freeze').isChecked(), true)
    assert.equal(await edit.locator('#edit-project-goal').inputValue(), '51000')
    assert.equal(await edit.locator('#edit-project-total').inputValue(), '7')
    await edit.locator('#edit-project-name').fill('Отмена')
    await page.locator('.workspace-dialog-modal ion-footer button').first().click()
    await edit.waitFor({state:'hidden'})
    const shareMenu = panel.locator('.project-actions .progress-share-menu')
    // Exercise native ClipboardItem encoding without replacing the user's clipboard.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        async write([item]) {
          const image = await item.getType('image/png')
          window.progressClipboard = { type: image.type, size: image.size,
            header: Array.from(new Uint8Array(await image.slice(0, 8).arrayBuffer())) }
        },
      } })
    })
    await shareMenu.locator('button').first().click()
    await shareMenu.getByRole('menuitem').first().click()
    await page.getByText(/Картинка прогресса добавлена в буфер обмена|Progress picture added to clipboard/).first().waitFor({timeout: 5000})
    const clipboard = await page.evaluate(() => {
      delete navigator.clipboard
      return window.progressClipboard
    })
    assert.equal(clipboard.type, 'image/png')
    assert.ok(clipboard.size > 1024)
    assert.deepEqual(clipboard.header, [137, 80, 78, 71, 13, 10, 26, 10])
    await shareMenu.locator('button').first().click()
    const download = page.waitForEvent('download')
    await shareMenu.locator('button').last().click()
    const png = await readFile(await (await download).path())
    const pixel = await page.evaluate(async data => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + data
      await image.decode()
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.drawImage(image, 540, 330, 1, 1, 0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data)
    }, png.toString('base64'))
    assert.ok([238, 34, 136, 255].every((v,i) => Math.abs(pixel[i] - v) < 6), JSON.stringify(pixel))
    await openResource(panel, 'notes')
    await recoverLostWrite(() => panel.locator('.new-note-button').click(), panel.locator('.workspace-error'), page.locator('#note-title'))
    await page.locator('#note-title').fill('Линия героя')
    await capture('notes-editor')
    await page.locator('.note-content-editor[contenteditable=true]').fill('Письмо')
    await page.locator('#note-tags').fill('герой, глава')
    await page.locator('#note-color').selectOption({index: 1})
    await page.locator('.checklist-editor button').click()
    await page.locator('.checklist-row input[type=text]').fill('Проверить')
    await context.setOffline(true)
    await page.locator('.note-form button[type=submit]').click()
    await page.locator('.note-form__error').waitFor()
    assert.equal(await page.locator('#note-title').inputValue(), 'Линия героя')
    await context.setOffline(false)
    await recoverLostWrite(() => page.locator('.note-form button[type=submit]').click(),
      page.locator('.note-form__error'), panel.locator('.notes-grid').getByText('Письмо'))
    await capture('notes-project')
    const note = panel.locator('.note-card')
    const primary = context
    const writer = await launch(profile + '-note-peer')
    const writerContext = context
    context = primary
    try {
      const other = await open(await unlock(writer), id)
      await openResource(other, 'notes')
      // Preserve the peer's title on a body-only change, then make an
      // explicit later edit of both fields using the same two profiles.
      let head
      for (const [remote, local, body] of [
        ['Черновик 1', null, 'Письмо автора'],
        ['Черновик 2', 'Линия героя', 'Письмо'],
      ]) {
        await note.locator('.note-card__header button').click()
        await other.locator('.note-card__header button').click()
        await writer.locator('#note-title').fill(remote)
        head = await saveMerged(writer.locator('.note-form button[type=submit]'), remote, head)
        await other.locator('.note-card').filter({hasText:remote}).waitFor()
        if (local) await page.locator('#note-title').fill(local)
        await page.locator('.note-content-editor[contenteditable=true]').fill(body)
        head = await saveMerged(page.locator('.note-form button[type=submit]'), body, head)
        await note.filter({hasText:local ?? remote}).getByText(body, {exact:true}).waitFor()
        await note.locator('.note-card__checklist').getByText('Проверить').waitFor()
      }
    } finally { await writerContext.close() }
    await page.bringToFront()
    await note.locator('.note-card__actions > button').first().click()
    await panel.locator('.note-card--pinned').waitFor()
    await note.locator('.note-card__actions > button').nth(3).click()
    await note.waitFor({state: 'detached'})
    await panel.locator('.archive-filter input').check()
    await panel.locator('.note-card--archived').waitFor()
    await note.locator('.note-card__actions > button').nth(3).click()
    await panel.locator('.note-card--archived').waitFor({state: 'detached'})
    await note.locator('.note-card__actions > button').first().click()
    await panel.locator('.note-card--pinned').waitFor({state: 'detached'})
    await panel.locator('.new-note-button').click()
    await page.locator('#note-title').fill('Удалить')
    await page.locator('.note-form button[type=submit]').click()
    const temporary = note.filter({hasText: 'Удалить'})
    await temporary.waitFor()
    const moveUp = temporary.locator('.note-card__actions > button').nth(1)
    await note.last().filter({hasText:'Удалить'}).waitFor()
    const reordered = await recoverLostWrite(() => moveUp.click(), panel.locator('.workspace-error'),
      note.first().filter({hasText:'Удалить'}))
    assert.equal(new URL(reordered.url()).searchParams.getAll('note_parent').length, 2)
    assert.deepEqual(reordered.request().postDataJSON().items.map(item => item.event.entity_type), ['note', 'note'])
    assert.ok(!reordered.request().postData().includes('Удалить'))
    page.once('dialog', dialog => dialog.accept())
    await temporary.locator('.icon-button--danger').click()
    await temporary.waitFor({state: 'detached'})
    await note.locator('.note-card__actions > button').first().click()
    await panel.locator('.notes-search input').fill('глава')
    await panel.locator('.note-card--pinned').waitFor()
    await panel.locator('.notes-search input').fill('')
    await switchResource(panel, 'maps')
    await mapFrame(panel).locator('me-tpc').first().waitFor()
    await checkFloatingNote(panel)
    const retry = page.waitForResponse(r => r.url().includes('/workspace/push?') && r.ok())
    await Promise.all([retry, backToOwner(panel)])
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await panel.getByTestId('start-game').click()
    await panel.getByTestId('cloud-game-coins').waitFor()
    await panel.locator('[data-game-tab="inventory"]').click()
    await panel.locator('.game-tabs + .character-quick-stats + #game-panel-inventory').waitFor()
    assert.equal(await panel.getByRole('tabpanel').getAttribute('aria-labelledby'), 'game-tab-inventory')
    await panel.locator('[data-game-tab="inventory"][aria-selected="true"]').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await panel.locator('[data-testid="cloud-project-back"]').waitFor()
    assert.equal(await panel.getAttribute('data-project-id'), id)
    const recordText = async total => {
      await panel.locator('[data-panel="texts"]').click()
      if (total === 21) {
        await panel.locator('.tiptap').click()
        await page.keyboard.press('ControlOrMeta+End')
        await page.keyboard.press('Enter')
        await page.keyboard.insertText('я')
      } else await panel.locator('.tiptap').fill('а'.repeat(total))
      const pushed = page.waitForResponse(r => r.url().includes('progress_version=1') && r.request().method() === 'POST' && r.ok())
      const record = panel.locator('.document-editor-view__actions button').first()
      await record.click()
      await pushed
      await panel.locator('.document-editor-view__actions [aria-live]').filter({ hasText: /Запись прогресса добавлена|Progress recording added/ }).waitFor()
      assert.equal(await record.isDisabled(), true)
      await panel.locator('.document-editor-view__back').click()
      await panel.locator('.history-table tbody tr').filter({ hasText: String(total) }).waitFor()
    }
    await recordText(20)
    await page.locator('.notification-center__count').filter({ hasText: /^2$/ }).waitFor()
    await page.getByTestId('notification-trigger').click()
    await page.getByTestId('mark-all-notifications').click()
    await page.locator('.notification-center__count').waitFor({ state: 'hidden' })
    await page.locator('.notification-center__header button').click()
    await recordText(21)
    await panel.getByTestId('archive-project').focus()
    await page.keyboard.press('Control+Shift+s')
    await page.waitForFunction(() => {
      const box = document.querySelector('#statistics-heading')?.getBoundingClientRect()
      return box && box.top >= 0 && box.bottom <= innerHeight
    })
    await page.keyboard.press('Control+Shift+h')
    await panel.getByTestId('archive-project').filter({ hasText: /Вернуть|Restore|active/i }).click({ timeout: 5000 })
    await panel.getByTestId('archive-project').filter({ hasText: /архив|archive/i }).waitFor({ timeout: 5000 })
    await panel.getByTestId('create-stage').first().click()
    await page.locator('#stage-name').fill('Черновик')
    await page.locator('#stage-goal').fill('150')
    await page.locator('#stage-auto-freeze').uncheck()
    await page.locator('#stage-total').fill('100')
    await page.locator('#stage-work-method').selectOption('manual')
    const submit = page.locator('button[form="stage-form"]')
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
    await panel.locator('.progress-entry-fields strong').filter({ hasText: '100' }).waitFor()
    assert.equal(await panel.locator('.history-table tbody tr').count(), 0)
    await panel.locator('.stage-open-button').filter({hasText:'Черновик'}).click()
    await panel.getByTestId('edit-stage').first().focus()
    await page.keyboard.press('Control+e')
    assert.equal(await page.locator('#stage-auto-freeze').isChecked(), false)
    await page.locator('#stage-total').fill('110')
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
    await panel.locator('.progress-entry-fields strong').filter({ hasText: '110' }).waitFor()
    await panel.getByTestId('cloud-project-notes-select').click()
    await panel.locator('#progress-entity option:checked').filter({hasText:'Черновик'}).waitFor({state:'attached'})
    await panel.locator('.progress-entry-fields strong').filter({hasText:'110'}).waitFor()
    await panel.locator('#progress-new-total').fill('130')
    await panel.locator('.progress-entry-form button[type=submit]').click()
    await panel.locator('.history-table tbody tr').filter({ hasText: '130' }).waitFor()
    await panel.locator('.history-table .positive-value').filter({ hasText: '+20' }).waitFor()
    const progressNotices = page.locator('.notification-stack .notification--success p')
    await progressNotices.filter({hasText: /добавлено 20|20 .*added to project/i}).waitFor()
    await panel.locator('.stage-open-button').filter({hasText:'Черновик'}).click()
    await panel.getByTestId('cloud-project-notes-select').waitFor()
    await panel.locator('.history-table .positive-value').filter({ hasText: '+20' }).waitFor()
    page.once('dialog', dialog => dialog.accept())
    await recordText(150)
    await recordText(140)
    await panel.locator('.history-table .negative-value').filter({ hasText: '-10' }).waitFor()
    let confirmation
    page.once('dialog', dialog => { confirmation = dialog.message(); return dialog.accept() })
    await panel.locator('.history-delete').first().click()
    assert.match(confirmation, /Оригинальная история|original history/i)
    await progressNotices.filter({hasText:/пересчитан|recalculat/i}).waitFor()
    await panel.locator('.history-table .negative-value').filter({hasText:'-10'}).waitFor({state:'hidden'})
    await panel.locator('.progress-hero strong').first().filter({ hasText: '150' }).waitFor()
    assert.equal(await panel.locator('#progress-new-total').count(), 0)
    await panel.locator('.document-summary strong').filter({hasText:'140'}).waitFor()
    page.once('dialog', dialog => dialog.accept())
    const stageCompletion = page.waitForResponse('**/workspace/push?*')
    await panel.getByTestId('complete-project').click({ timeout: 5000 })
    const completed = await stageCompletion
    assert.deepEqual(completed.request().postDataJSON().items.map(i => i.event.entity_type),
      ['stage','project_game','account_game'])
    assert.equal(completed.status(), 200)
    await panel.getByTestId('complete-project').waitFor({ state: 'hidden', timeout: 5000 })
    await context.close()
    page = await launch(profile + '-fresh', {width: 390, height: 844})
    card = await unlock(page)
    await card.locator('.project-card__cover').waitFor()
    await page.locator('a[href="/cloud?section=notes"]:visible').first().click()
    await card.locator('.resource-tile h2').filter({ hasText: fixture.expectedProjectName }).waitFor()
    await card.locator('.resource-search input').fill('Нет такого проекта')
    assert.equal(await card.locator('.resource-tile').count(), 0)
    await card.locator('.resource-search input').fill('')
    const popupOpened = context.waitForEvent('page')
    await card.locator('.resource-tile button').last().click()
    const popup = await popupOpened
    await popup.waitForURL('**/login?section=notes#' + id)
    await popup.close()
    await card.locator('.resource-tile button').first().click()
    await card.locator('.notes-grid').getByText('Письмо').waitFor()
    await card.locator('.note-card__checklist').getByText('Проверить').waitFor()
    await card.locator('.note-card').filter({hasText:'Герой на карте'}).getByText('Исправлено перед выходом').waitFor()
    assert.equal(await card.locator('.cloud-reader__stages, .web-projects__header, .web-projects__actions').count(), 0)
    assert.equal(await card.locator('.stage-picker, .workspace-tabs').count(), 0)
    await card.locator('.notes-back-link').click()
    await card.locator('.resource-search').waitFor()
    assert.match(await page.title(), /^(Заметки проектов|Project Notes) · worta$/)
    await capture('notes-hub')
    await page.setViewportSize({width:1920, height:980})
    await page.emulateMedia({colorScheme:'dark'})
    const grid = await card.locator('.resource-grid').boundingBox()
    assert.ok(grid && Math.abs(grid.width - 1344) < 1, JSON.stringify(grid))
    await capture('notes-hub-wide')
    await card.locator('.resource-tile button').first().click()
    await card.locator('.notes-grid').waitFor()
    assert.match(await page.title(), /^(Заметки проекта|Project Notes) · worta$/)
    await capture('notes-wide')
    await page.goBack()
    await card.locator('.resource-search').waitFor()
    assert.match(await page.title(), /^(Заметки проектов|Project Notes) · worta$/)
    await page.goForward()
    await card.locator('.notes-grid').getByText('Письмо').waitFor()
    await card.locator('.notes-back-link').click()
    await page.setViewportSize({width:390, height:844})
    await page.locator('.mobile-navigation a[href="/cloud"]').click()
    await card.locator('[data-cloud-project-id]').getByText(fixture.expectedProjectName, {exact:true}).waitFor()
    assert.match(await page.title(), /^(Проекты|Projects) · worta$/)
    await card.locator('#project-search').fill('черновик')
    await card.locator('[data-cloud-project-id]').waitFor()
    await card.locator('.clear-search').click()
    assert.equal(await card.locator('#project-search').inputValue(), '')
    panel = await open(card, id)
    const checkProjectLayout = async (width, phone) => {
      await page.setViewportSize({width, height:844})
      const actions = panel.locator(phone ? '.phone-actions' : '.project-actions--wide')
      await actions.waitFor()
      const layout = await actions.evaluate(nav => {
        const style = getComputedStyle(nav)
        return {
          display: style.display,
          columns: style.display === 'grid' ? style.gridTemplateColumns.split(' ').length : 0,
          fits: nav.scrollWidth <= nav.clientWidth + 1,
          width: nav.closest('.detail-workspace').clientWidth,
        }
      })
      assert.equal(layout.display, phone ? 'grid' : 'flex')
      if (phone) {
        assert.equal(layout.columns, 4)
        assert.deepEqual(await actions.locator('button').evaluateAll(buttons =>
          buttons.map(button => button.dataset.panel ?? button.getAttribute('aria-haspopup'))),
        ['texts', 'notes', 'maps', 'dialog'])
      } else {
        assert.deepEqual(await actions.locator('[data-panel]').evaluateAll(buttons =>
          buttons.map(button => button.dataset.panel)), ['notes', 'maps'])
      }
      assert.ok(layout.fits, JSON.stringify(layout))
      assert.ok(layout.width <= Math.min(width, 1216))
    }
    await checkProjectLayout(390, true)
    await page.goBack()
    await card.locator('#project-search').waitFor()
    await page.goForward()
    const sheet = await phoneActions(panel)
    const mobileShare = sheet.locator('.project-actions .progress-share-menu')
    await mobileShare.locator('button').first().click()
    const menuBox = await mobileShare.locator('[role="menu"]').boundingBox()
    const buttonBox = await mobileShare.locator('button').first().boundingBox()
    const chevron = await mobileShare.locator('.progress-share-menu__chevron').boundingBox()
    assert.ok(chevron.x >= buttonBox.x && chevron.x + chevron.width <= buttonBox.x + buttonBox.width)
    assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 390)
    await mobileShare.locator('button').first().click()
    await sheet.locator('header button').click()
    await sheet.waitFor({state:'hidden'})
    await checkProjectLayout(600, false)
    await checkProjectLayout(1440, false)
    await checkProjectLayout(390, true)
    await panel.getByText('Черновик', {exact:true}).first().click()
    await panel.locator('.history-table tbody tr').filter({hasText:'150'}).waitFor()
    assert.equal(await panel.locator('.history-table tbody tr').count(), 2)
    await panel.getByTestId('cloud-project-notes-select').waitFor()
    await page.goBack()
    await panel.getByTestId('create-stage').waitFor().catch(async cause => {
      throw new Error('Back from stage: ' + (await card.innerText()).slice(0,350), {cause})
    })
    await page.goForward()
    await panel.getByTestId('cloud-project-notes-select').waitFor()
    await panel.locator('.history-table tbody tr').filter({hasText:'150'}).waitFor()
    await page.getByTestId('notification-trigger').click()
    await page.locator('.notification-center__item:not(.notification-center__item--unread)').first().waitFor()
    assert.equal(await page.locator('.notification-center__item:not(.notification-center__item--unread)').count(), 2)
    assert.equal(await page.locator('.notification-center__item--unread').count(), 7)
    await page.locator('.notification-center__header button').click()
    // The completed stage has no notes. Project notes must not leak into its scope.
    await openResource(panel, 'notes')
    assert.equal(await panel.locator('.notes-grid, .note-card').count(), 0)
    await backToOwner(panel, 'Черновик')
    await page.setViewportSize({width:1440, height:920})
    assert.equal(await card.getByTestId('cloud-project-back').count(), 0)
    assert.equal(await panel.locator('.back-link').count(), 1)
    await panel.getByTestId('cloud-project-notes-select').click()
    await card.getByTestId('cloud-project-back').waitFor()
    assert.equal(await panel.locator('.back-link').count(), 1)
    const priorStage = await panel.locator('.stage-card').getAttribute('data-stage-id')
    assert.ok(priorStage)
    await panel.getByTestId('create-stage').click()
    await page.locator('#stage-name').fill('  Черновик  ')
    await page.locator('button[form="stage-form"]').click()
    await page.locator('#stage-form .workspace-form-error').waitFor()
    await page.locator('#stage-name').fill('Второй этап')
    await page.locator('button[form="stage-form"]').click()
    await page.locator('button[form="stage-form"]').waitFor({state:'hidden'})
    await panel.locator('.stage-open-button').filter({hasText:'Второй этап'}).waitFor()
    assert.equal(await panel.getByTestId('cloud-project-notes-select').count(),0)
    const historyOwner = panel.locator('#progress-entity')
    assert.equal(await historyOwner.inputValue(), priorStage)
    assert.equal(await panel.locator('#progress-new-total').count(), 0)
    await historyOwner.selectOption({label:'Второй этап'})
    await panel.locator('#progress-new-total:enabled').waitFor()
    await historyOwner.selectOption(priorStage)
    await panel.locator('#progress-new-total').waitFor({state:'detached'})
    const toggle = panel.locator('.stage-order-toggle')
    await toggle.click()
    const stages = panel.locator('.stage-card')
    await stages.last().click({button:'right'})
    assert.equal(await page.getByRole('menuitem', {name:/^(Удалить|Delete)$/}).isDisabled(), true)
    await page.keyboard.press('Escape')
    const bounds = await stages.first().boundingBox()
    const point = {pointerId:53, clientX:bounds.x + 10, clientY:bounds.y + 10}
    await stages.last().locator('.stage-drag-handle').dispatchEvent('pointerdown', {pointerId:53, button:0, clientX:0, clientY:0})
    await stages.first().dispatchEvent('pointermove', point)
    await stages.first().dispatchEvent('pointercancel', point)
    assert.equal(await stages.first().locator('h3').innerText(), 'Черновик')
    await stages.last().locator('.stage-drag-handle').dragTo(stages.first(), {steps: 12})
    assert.equal(await stages.first().locator('h3').innerText(), 'Второй этап')
    const orderPush = page.waitForResponse(r => r.url().includes('/workspace/push?'))
    await toggle.click()
    assert.equal((await orderPush).status(), 200)
    await panel.locator('.stage-order-toggle:enabled').waitFor()
    assert.equal(await stages.first().locator('h3').innerText(), 'Второй этап')
    await context.close()
    page = await launch(profile + '-order')
    card = await unlock(page)
    panel = await open(card, id)
    assert.equal(await panel.locator('.stage-card h3').first().innerText(), 'Второй этап')
    await panel.getByTestId('edit-project').click()
    await page.locator('#project-edit-form label').filter({hasText:/Объединять карты этапов|Merge stage cards|Combine stage maps/i}).locator('input').check()
    await page.locator('button[form="project-edit-form"]').click()
    await page.locator('#project-edit-form').waitFor({state:'hidden'})
    await page.locator('a[href="/cloud?section=maps"]:visible').first().click()
    await card.locator('.resource-tile button').first().click()
    const frame = mapFrame(panel)
    await frame.locator('me-tpc').filter({hasText:'Второй этап'}).first().waitFor()
    assert.match(await page.title(), /^(Карта проекта|Project map) · worta$/)
    await frame.locator('me-tpc').filter({hasText:'✅ Черновик'}).first().waitFor()
    await frame.locator('me-tpc').filter({hasText:'Второй этап'}).first().click()
    await page.keyboard.press('Tab')
    await frame.locator('#input-box').fill('Ветка этапа')
    const response = await recoverLostWrite(async () => {
      await frame.locator('#input-box').press('Enter')
      // Edit both owners within the same autosave debounce.
      await frame.locator('me-root me-tpc').first().click()
      await page.keyboard.press('Tab')
      await frame.locator('#input-box').fill('Ветка проекта')
      await frame.locator('#input-box').press('Enter')
    }, panel.locator('.mindmap-editor__error'),
    panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }))
    assert.equal(new URL(response.url()).searchParams.getAll('map_parent').length, 2)
    const batch = response.request().postDataJSON().items
    assert.deepEqual(batch.map(item => item.event.entity_type), ['map', 'map'])
    assert.equal(batch[0].event.entity_id, 'project-map')
    assert.match(batch[1].event.entity_id, /^stage-map-/)
    assert.ok(!JSON.stringify(batch).includes('Ветка'))
    // A project opened from Maps returns to the hub. Open the isolated stage
    // from Projects, then use its own Back action before reopening the combined map.
    await panel.locator('.notes-back-link').click()
    await card.locator('.resource-search').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    await panel.getByTestId('cloud-project-back').waitFor()
    assert.equal(await panel.getAttribute('data-project-id'), id)
    const openStageMap = async () => {
      await panel.locator('.stage-open-button').filter({hasText:'Второй этап'}).click()
      await panel.getByTestId('cloud-project-notes-select').waitFor()
      await openResource(panel, 'maps')
    }
    const reopenCombinedMap = async () => {
      await backToOwner(panel, 'Второй этап')
      await panel.getByTestId('cloud-project-notes-select').click()
      await panel.getByTestId('cloud-project-back').waitFor()
      await openResource(panel, 'maps')
    }
    await openStageMap()
    await frame.locator('me-tpc').filter({hasText:'Ветка этапа'}).first().waitFor()
    assert.equal(await frame.locator('me-tpc').filter({hasText:'✅ Черновик'}).count(), 0)
    assert.equal(await frame.locator('me-tpc').filter({hasText:'Ветка проекта'}).count(), 0)
    await reopenCombinedMap()
    for (const title of ['Ветка проекта', 'Ветка этапа'])
      await frame.locator('me-tpc').filter({hasText:title}).first().waitFor()
    {
      // Two profiles edit both owners of the combined map in separate batches.
      const addPair = async (target, prefix) => {
        const canvas = mapFrame(target)
        for (const [label, child] of [['Второй этап', 'этап'], [null, 'проект']]) {
          const parent = label ? canvas.locator('me-tpc').filter({ hasText: label }) : canvas.locator('me-root me-tpc')
          await parent.first().click()
          await target.page().keyboard.press('Tab')
          await canvas.locator('#input-box').fill(prefix + ' ' + child)
          await canvas.locator('#input-box').press('Enter')
        }
      }
      const primary = context
      let remoteMaps
      const peer = await launch(profile + '-combined-peer')
      const peerContext = context
      context = primary
      try {
        const peerCard = await unlock(peer)
        await peer.locator('a[href="/cloud?section=maps"]:visible').first().click()
        await peerCard.locator('.resource-tile button').first().click()
        const other = peerCard.getByTestId('cloud-project-read')
        assert.equal(await other.getAttribute('data-project-id'), await panel.getAttribute('data-project-id'))
        await mapFrame(other).locator('me-tpc').filter({ hasText: 'Ветка проекта' }).first().waitFor()
        const [pushed] = await Promise.all([
          peer.waitForResponse(r => r.url().includes('/workspace/push?')),
          addPair(other, 'Облако'),
        ]).catch(async cause => {
          throw new Error(JSON.stringify({
            topics: await mapFrame(other).locator('me-tpc').allInnerTexts(),
            state: await other.locator('.mindmap-editor__status,.mindmap-editor__error').allTextContents(),
          }), {cause})
        })
        assert.ok(pushed.ok(),String(pushed.status()))
        remoteMaps = pushed.request().postDataJSON().items.map(item => item.event)
        assert.equal(remoteMaps.length, 2)
        await other.locator('.mindmap-editor__status').filter({hasText:/Все изменения сохранены|All changes (are )?saved/}).waitFor()
        for (const title of ['Облако этап', 'Облако проект'])
          await mapFrame(other).locator('me-tpc').filter({hasText:title}).first().waitFor()
      } finally { await peerContext.close() }
      await page.bringToFront()
      const [merged] = await Promise.all([
        page.waitForResponse(r => r.url().includes('map_parent=')),
        addPair(panel, 'Локальная'),
      ])
      assert.equal(merged.status(), 200)
      assert.deepEqual(new URL(merged.url()).searchParams.getAll('map_parent'), remoteMaps.map(event => event.event_id))
      assert.deepEqual(merged.request().postDataJSON().items.map(({event}) => [event.entity_id, event.revision]),
        remoteMaps.map(event => [event.entity_id, event.revision + 1]))
      await panel.locator('.mindmap-editor__status').filter({hasText:/Все изменения сохранены|All changes (are )?saved/}).waitFor()
      await backToOwner(panel)
      await openStageMap()
      await frame.locator('me-tpc').filter({hasText:'Локальная этап'}).first().waitFor()
      assert.equal(await frame.locator('me-tpc').filter({hasText:'Локальная проект'}).count(), 0)
      await reopenCombinedMap()
      await frame.locator('me-tpc').filter({hasText:'Локальная проект'}).first().waitFor()
      assert.equal(await frame.locator('me-tpc').filter({hasText:'Облако этап'}).count(), 0)
    }
  } else if (fixture.webCreate) {
    let { card, id } = await createProject()
    const secondName = 'Второй облачный черновик'
    await card.getByTestId('new-project').click()
    const dialog = page.locator('.project-create-modal')
    await dialog.locator('#project-name').fill('  ' + fixture.expectedProjectName + '  ')
    await dialog.locator('#project-goal').fill('65432')
    await dialog.locator('button[type="submit"]').click()
    await dialog.locator('.form-error-summary').waitFor()
    assert.equal(await dialog.locator('#project-goal').inputValue(), '65432')
    await dialog.locator('#project-name').fill('Отказ сервера')
    const rejectCreate = route => route.fulfill({ status:503, contentType:'application/json', body:'{}' })
    await page.route('**/workspace/push?*', rejectCreate)
    await Promise.all([page.waitForResponse(r => r.url().includes('/workspace/push?') && r.status() === 503),
      dialog.locator('button[type="submit"]').click()])
    await dialog.locator('.form-error-summary').waitFor()
    await page.unroute('**/workspace/push?*', rejectCreate)
    assert.equal(await dialog.locator('#project-goal').inputValue(), '65432')
    await dialog.locator('#project-name').fill(secondName)
    assert.equal(await dialog.locator('#project-name').inputValue(), secondName)
    await dialog.locator('button[type="submit"]').click()
    await returnFromNewProject(card, secondName)
    const secondTile = card.locator('[data-cloud-project-id]').getByText(secondName, { exact: true })
    await secondTile.waitFor().catch(async error => {
      throw new Error(`Second project did not appear. Form: ${await card.innerText()}; catalog: ${await card.getByTestId('server-cloud-project-catalog').innerText()}`, { cause: error })
    })
    const secondId = await secondTile.evaluate(el => el.closest('[data-cloud-project-id]').dataset.cloudProjectId)
    const verifyEmpty = async (edit = false) => {
      const search = card.locator('input[type="search"]')
      await search.fill(secondName)
      await card.locator(`[data-cloud-project-id="${secondId}"]`).waitFor()
      await card.locator('[data-cloud-project-id]').nth(1).waitFor({state:'detached'})
      assert.equal(await card.locator('[data-cloud-project-id]').count(), 1)
      await search.fill('')
      await card.locator('#project-sort').selectOption('name')
      const panel = await open(card, id)
      const metadata = panel.getByTestId('cloud-project-metadata')
      await metadata.getByRole('heading', { name: fixture.expectedProjectName }).waitFor()
      const textButton = panel.locator('[data-panel="texts"]')
      if (edit) {
        await metadata.locator('.empty-history').waitFor()
        assert.equal(await metadata.getByTestId('cloud-project-empty').count(), 0)
        page.once('dialog', dialog => dialog.dismiss())
        await textButton.click()
        await textButton.waitFor()
        assert.equal(await panel.locator('.tiptap').count(), 0)
        page.once('dialog', dialog => dialog.accept())
      }
      await textButton.click()
      const manuscript = panel.locator('.tiptap[contenteditable=true]')
      await manuscript.waitFor()
      if (edit) {
        await manuscript.fill('Project manuscript')
        await panel.locator('.document-editor-view__actions [aria-live]').filter({hasText:'Сохранено'}).waitFor()
      }
      await manuscript.getByText('Project manuscript').waitFor()
      await panel.locator('.document-editor-view__back').click()
      await openResource(panel, 'notes')
      await panel.locator('.new-note-button').waitFor()
      await switchResource(panel, 'maps')
      await mapFrame(panel).locator('me-tpc').first().waitFor()
      await backToOwner(panel)
      assert.equal(await panel.getByRole('alert').count(), 0)
      await page.locator('a[href="/cloud?section=game"]:visible').first().click()
      await panel.getByTestId('game-empty').waitFor()
      assert.equal(await panel.getByTestId('cloud-project-metadata').count(), 0)
      await page.locator('a[href="/cloud"]:visible').first().click()
      await panel.getByTestId('cloud-project-back').waitFor()
      assert.equal(await panel.getAttribute('data-project-id'), id)
      await page.locator('a[href="/cloud"]:visible').first().click()
      await open(card, secondId)
      await card.getByTestId('cloud-project-metadata').getByRole('heading', { name: secondName }).waitFor()
      await card.getByTestId('cloud-project-metadata').locator('.progress-hero strong').filter({ hasText: /65[\s,.]?432/ }).waitFor()
      if (edit) {
        await panel.getByTestId('edit-project').click()
        const plan = page.locator('#project-edit-form')
        await plan.locator('[name=no_deadline]').uncheck()
        await plan.locator('#edit-project-personal-goal').fill('321')
        page.once('dialog', dialog => dialog.accept())
        await page.locator('button[form="project-edit-form"]').click()
        await plan.waitFor({state:'detached',timeout:10000})
      }
      await card.getByTestId('cloud-project-metadata').locator('.fact-card strong').filter({hasText: /321/}).waitFor()
      if (edit) {
        for (const [action, title] of [['create-stage', 'First stage'], ['edit-stage', 'First revision'], ['create-stage', 'Second stage'], ['create-stage', 'Third stage']]) {
          if (action === 'edit-stage') await panel.locator('.stage-open-button').filter({hasText:'First stage'}).click()
          if (title === 'Second stage') await panel.getByTestId('cloud-project-notes-select').click()
          await panel.getByTestId(action).first().click()
          await page.locator('#stage-name').fill(title)
          await page.locator('#stage-goal').fill('16000')
          if (title === 'Third stage') await page.locator('#stage-total').fill('16000')
          const submit = page.locator('button[form="stage-form"]')
          await submit.click()
          await submit.waitFor({state:'hidden'})
        }
      }
      if (await panel.getByTestId('cloud-project-notes-select').count()) await panel.getByTestId('cloud-project-notes-select').click()
      await panel.locator('.stage-open-button').filter({hasText:'First revision'}).waitFor()
      await panel.locator('.stage-open-button').filter({hasText:'Second stage'}).waitFor()
      await panel.locator('.stage-open-button').filter({hasText:'Third stage'}).waitFor()
      if (edit) {
        await page.locator('.sidebar-toggle[aria-expanded="true"]').click()
        await page.waitForFunction(() => {
          const main = document.querySelector('#main-content').getBoundingClientRect()
          const hero = document.querySelector('.progress-hero').getBoundingClientRect()
          const cards = [...document.querySelectorAll('.stage-card')]
          return main.left === 76 && Math.abs(main.left + main.right - hero.left - hero.right) < 3 && hero.width === 1088
            && cards.length === 3 && cards.every(card => card.offsetTop === cards[0].offsetTop)
        }, null, {timeout: 5000})
      }
      const third = panel.locator('.stage-card').filter({ hasText: 'Third stage' })
      if (edit) {
        const ownerSelect = panel.locator('#progress-entity')
        await ownerSelect.selectOption({label:'Third stage'})
        assert.equal(await panel.locator('#progress-new-total').inputValue(), '16000')
        await ownerSelect.selectOption({label:'Second stage'})
        assert.equal(await panel.locator('#progress-new-total').inputValue(), '0')
        assert.equal(await panel.getByTestId('cloud-project-back').count(), 1)
        await panel.getByTestId('cloud-project-back').click()
        await open(card, secondId)
        await ownerSelect.locator('option:checked').filter({hasText:'Second stage'}).waitFor({state:'attached'})
        assert.equal(await panel.locator('#progress-new-total').inputValue(), '0')
        await third.click({button:'right'})
        await page.getByRole('menuitem', {name:'Завершить'}).click()
      }
      await third.locator('.stage-completed').waitFor()
      const stageSort = panel.locator('#stage-sort')
      if (edit) {
        const updated = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
        await stageSort.selectOption('updated')
        assert.ok((await updated).ok())
        assert.match(await panel.locator('.stage-card').first().innerText(), /Third stage/)
        const saved = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
        await stageSort.selectOption('name')
        assert.ok((await saved).ok())
      }
      await page.waitForFunction(() => document.getElementById('stage-sort')?.value === 'name')
      await capture(edit ? 'project' : 'mobile')
      if (edit) {
        const share = panel.locator('.project-actions .progress-share-menu')
        await share.locator('button').first().click()
        const download = page.waitForEvent('download', {timeout: 8000})
        await share.locator('button').last().click()
        assert.match((await download).suggestedFilename(), /[.]png$/i)
        await page.locator('.sidebar-toggle').click()
      }
      await panel.locator('.stage-open-button').filter({ hasText: 'First revision' }).click()
      if (edit) page.once('dialog', dialog => dialog.accept())
      await panel.locator('[data-panel="texts"]').click()
      const editor = panel.getByTestId('cloud-document-read')
      if (edit) {
        await editor.locator('.tiptap').click()
        await page.keyboard.type('Test manuscript')
        await editor.locator('.document-editor-view__zoom button').last().click()
        await editor.locator('.document-editor-view__typewriter-toggle').click()
        await capture('text-editor')
        await editor.locator('.document-editor-view__actions [aria-live]').filter({hasText:'Сохранено'}).waitFor()
      }
      await editor.locator('.tiptap').getByText('Test manuscript').waitFor()
      await panel.locator('.document-editor-view__back').click()
      await openResource(panel, 'maps')
      const frame = mapFrame(panel)
      const topics = frame.locator('me-tpc')
      if (edit) {
        await topics.first().click()
        await page.keyboard.press('Tab')
        await topics.nth(1).waitFor()
        await page.keyboard.press('Enter')
        await panel.locator('.mindmap-editor__status').filter({ hasText: 'Все изменения сохранены' }).waitFor()
        await topics.first().click({button:'right'})
        await frame.locator('.context-menu').waitFor()
        await capture('map-menu')
        const published = page.waitForResponse(r => r.url().includes('/workspace/push?') && r.ok())
        await frame.locator('.context-menu').getByText('Добавить дочерний элемент', {exact:false}).first().click()
        await topics.nth(2).waitFor()
        await page.keyboard.press('Enter')
        await published
        await panel.locator('.mindmap-editor__status').filter({ hasText: 'Все изменения сохранены' }).waitFor()
      }
      await topics.nth(2).waitFor()
      await backToOwner(panel, 'First revision')
      await panel.getByTestId('cloud-project-notes-select').click()
      await card.getByTestId('cloud-project-back').click()
      assert.equal(await card.locator(`[data-cloud-project-id="${secondId}"]`).evaluate(button => button === document.activeElement), true)
      assert.ok(!(await card.getByTestId('server-cloud-project-catalog').innerText()).includes(id))
    }
    await setRussianDarkAppearance()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
    await verifyEmpty(true)
    const goTo = async section => {
      const menu = page.locator('.map-menu-toggle[aria-expanded="false"]')
      if (await menu.isVisible()) await menu.click()
      await page.locator(`a[href="/cloud?section=${section}"]:visible`).first().click()
    }
    for (const section of ['maps', 'notes', 'texts']) {
      await goTo(section)
      const rows = card.locator(section === 'texts' ? '.texts .document-link' : '.resource-tile')
      await rows.nth(1).waitFor({ timeout: 8000 })
      assert.equal(await rows.count(), 2)
      if (section === 'texts') {
        const input = card.locator('#texts-search')
        await input.fill('first revision')
        assert.equal(await rows.count(), 1)
        assert.equal(await rows.locator('strong').innerText(), secondName + ': First revision')
        await input.fill('unknown text 556613')
        assert.equal(await rows.count(), 0)
        await card.locator('.clear-search').click()
      }
      await capture(section)
      const row = rows.filter({ hasText: secondName })
      await (section === 'texts' ? row : row.locator('button').first()).click()
      if (section === 'texts') {
        await card.locator('.tiptap').getByText('Test manuscript').waitFor()
        await card.locator('.document-editor-view__zoom').getByText('110%').waitFor()
        await card.locator('.document-editor-view__typewriter-toggle[aria-pressed=true]').waitFor()
        await card.locator('.tiptap[contenteditable=true]').focus()
        await page.keyboard.press('Escape')
        await card.getByTestId('cloud-project-metadata').getByRole('heading', { name: 'First revision' }).waitFor({timeout:4000})
          .catch(async error => { throw new Error('Editor escape: ' + page.url() + ' ' + (await card.innerText()).slice(0, 400), {cause:error}) })
        await goTo('texts')
        await rows.nth(1).waitFor()
      } else {
        if (section === 'maps') {
          await mapFrame(card).locator('me-tpc').first().waitFor()
          const viewport = page.viewportSize()
          assert.deepEqual(await card.locator('.mindmap-editor__frame').boundingBox(), { x: 0, y: 0, ...viewport })
          assert.equal(await page.locator('.sidebar').isVisible(), false)
          const menu = await card.locator('.map-menu-toggle').boundingBox()
          const location = await card.locator('.notes-location').boundingBox()
          assert.ok(menu.x + menu.width <= location.x && menu.y === location.y)
        } else await card.locator('.new-note-button').waitFor()
        await goTo('help')
        await page.locator('.help-article').waitFor()
        await goTo(section)
        await card.locator('.notes-back-link').waitFor()
        if (section === 'maps') await card.locator('.map-menu-toggle').waitFor()
        assert.equal(await card.getByTestId('cloud-project-read').getAttribute('data-project-id'), secondId)
        await goTo(section)
        await rows.nth(1).waitFor()
      }
    }
    await goTo('help')
    await page.locator('.help-article').waitFor({ timeout: 8000 })
    await capture('help')
    await page.locator('#help-search-input').fill('Shift')
    await page.locator('.help-results button').filter({ hasText: /Web/i }).first().click()
    assert.match(await page.locator('.help-article').innerText(), /Shift/)
    await goTo('settings')
    assert.equal(await page.locator('#settings-theme').inputValue(), 'dark')
    await page.locator('a.navigation-link[href="/cloud"]').click()
    await card.getByTestId('cloud-project-metadata').getByRole('heading', { name: 'First revision' }).waitFor()
    await page.locator('a.navigation-link[href="/cloud"]').click()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
    const boxes = await card.locator('.project-card').evaluateAll(cards => cards.map(c => c.getBoundingClientRect()))
    assert.equal(boxes.length, 2)
    assert.equal(boxes[0].top, boxes[1].top)
    assert.ok(boxes[0].right < boxes[1].left)
    assert.ok(Math.abs(boxes[0].width - 324) < 1)
    await capture('projects')
    const cookies = await context.cookies()
    assert.ok(cookies.some(cookie => cookie.name === '__Host-worta-session' && cookie.secure && cookie.httpOnly))
    const gate = page.waitForResponse(r => r.url().endsWith('/game-reader-capabilities') && r.request().method() === 'GET' && r.ok())
    await page.addInitScript(() => {
      window.sawLogin = false
      window.cardSnapshots = []
      window.sawCatalogLoader = false
      new MutationObserver(records => {
        window.sawCatalogLoader ||= !!document.querySelector('[data-testid="project-catalog-loading"][aria-busy="true"]')
        const cards = document.querySelectorAll('[data-cloud-project-id]')
        if (cards.length) {
          const snapshot = Array.from(cards, card => card.querySelector('h2')?.textContent ?? null)
          if (JSON.stringify(snapshot) !== JSON.stringify(window.cardSnapshots.at(-1))) window.cardSnapshots.push(snapshot)
        }
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches('.web-account:not(.web-account--workspace)')
            || node.querySelector('.web-account:not(.web-account--workspace)'))) window.sawLogin = true
        }
      }).observe(document, { childList: true, subtree: true })
    })
    await page.reload()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
    assert.equal(await page.evaluate(() => window.sawLogin), false)
    assert.equal(await page.evaluate(() => window.sawCatalogLoader), true)
    const titles = await card.locator('[data-cloud-project-id] h2').allTextContents()
    assert.equal(titles.length, 2)
    assert.deepEqual(await page.evaluate(() => window.cardSnapshots), [titles])
    await goTo('game')
    await card.getByTestId('game-empty').waitFor({ timeout: 8000 })
    await card.locator('.state-panel[aria-busy="true"]').waitFor({ state: 'detached' })
    // The Web reader declares its capabilities after the codec self-test.
    assert.deepEqual(await (await gate).json(), { ready: true, missing_devices: 0 })
    assert.equal(await card.getByTestId('start-game').isEnabled(), true)
    await goTo('settings')
    await page.getByTestId('cloud-account-lock').click()
    await card.locator('input[autocomplete=off]').waitFor()
    await page.reload()
    await card.locator('input[autocomplete=off]').waitFor()
    await capture('unlock')
    await card.getByTestId('cloud-account-logout').click()
    await card.locator('input[autocomplete=username]').waitFor()
    await page.reload()
    await card.locator('input[autocomplete=username]').waitFor()
    assert.ok(!(await context.cookies()).some(cookie => cookie.name === '__Host-worta-session'))
    await context.close()
    page = await launch(`${profile}-fresh`, { width: 390, height: 844 })
    card = await unlock(page)
    await card.getByTestId('new-folder').waitFor()
    await card.locator('.project-card').nth(1).waitFor()
    const bell = await page.getByTestId('notification-trigger').boundingBox()
    for (const action of ['new-project', 'new-folder']) {
      const button = await card.getByTestId(action).boundingBox()
      assert.ok(button.y >= bell.y + bell.height || button.x + button.width <= bell.x)
    }
    assert.ok(await page.locator('.mobile-navigation').evaluate(nav => nav.scrollWidth <= nav.clientWidth))
    assert.ok(await page.locator('#main-content').evaluate(el => el.scrollWidth <= el.clientWidth))
    await capture('mobile-projects')
    await verifyEmpty()
  } else {
    await verify(page)
    if (fixture.reload) {
      await page.waitForLoadState('networkidle')
      await page.reload()
      await page.waitForURL('**/login')
      await verify(page)
    }
    if (fixture.reload) {
      const panel = page.getByTestId('cloud-project-read')
      await panel.locator('.tiptap strong').waitFor()
      assert.equal(await panel.locator('.tiptap a').count(), 0)
      await panel.locator('.document-editor-view__back').click()
      await panel.getByTestId('cloud-project-notes-select').click()
      // Desktop keeps manuscripts under their stage when a project has stages.
      for (const [action, title] of [['create-stage', 'Web stage'], ['edit-stage', 'Revised stage']]) {
        if (action === 'edit-stage') await panel.locator('.stage-open-button').filter({hasText:'Web stage'}).click()
        await panel.getByTestId(action).first().click()
        await page.locator('#stage-name').fill(title)
        await page.locator('#stage-goal').fill('12345')
        await page.locator('#stage-work-method').selectOption('app')
        await page.locator('#stage-form [name=no_deadline]').uncheck()
        await page.locator('#stage-deadline').fill('2030-01-01')
        await page.locator('#stage-personal-goal').fill('321')
        if (action === 'edit-stage') await page.locator('#stage-recalculate-plan').check()
        const submit = page.locator('button[form="stage-form"]')
        await submit.click()
        await submit.waitFor({state:'hidden'})
      }
      await panel.getByTestId('cloud-project-notes-select').click()
      const stage = panel.locator('[data-stage-id]').filter({hasText:'Revised stage'})
      fixture.stages.push(await stage.getAttribute('data-stage-id'))
      await stage.locator('.stage-open-button').click()
      await panel.locator('[data-panel="texts"]').click()
      const editor = panel.locator('.tiptap')
      const status = panel.locator('.document-editor-view__actions [aria-live]')
      const writes = []
      const track = request => {
        if (request.url().includes('/workspace/push?')) writes.push(request.postData())
      }
      page.on('request', track)
      await page.evaluate(() => {
        const original = window.fetch
        window.fetch = async (...args) => {
          const response = await original(...args)
          if (response.ok && response.url.includes('/workspace/push?')) {
            window.fetch = original
            throw new TypeError('Response lost')
          }
          return response
        }
      })
      await editor.fill('Web draft')
      const retry = panel.locator('.document-editor-view__actions button').last()
      await retry.filter({hasText:/Повторить|Retry|Repeat|Try again/i}).waitFor()
      assert.equal(await editor.innerText(), 'Web draft')
      assert.equal(writes.length, 1)
      assert.ok(writes[0] && !writes[0].includes('Web draft'))
      await retry.click()
      await status.filter({hasText:/Сохранено|Saved/}).waitFor()
      page.off('request', track)
      // Native recovery replays the same sealed event after a lost response.
      assert.equal(writes.length, 2)
      assert.ok(writes[1] === writes[0], 'retry changed the encrypted event')
      await editor.fill('Web revision')
      await status.filter({hasText:/Сохранено|Saved/}).waitFor()
      await panel.locator('.document-editor-view__back').click()
      await openResource(panel, 'maps')
      await renameRoot(panel, 'Web draft')
      await renameRoot(panel, 'Web revision')
      await switchResource(panel, 'notes', 'Revised stage')
      await panel.locator('.new-note-button').click()
      for (const title of ['Web note', 'Updated note']) {
        await page.locator('#note-title').fill(title)
        if (title === 'Web note') {
          await page.locator('.checklist-editor button').click()
          await page.locator('.checklist-row input[type=text]').fill('Check outline')
          await page.locator('.checklist-row input[type=checkbox]').check()
        } else {
          assert.equal(await page.locator('.checklist-row input[type=text]').inputValue(), 'Check outline')
          assert.ok(await page.locator('.checklist-row input[type=checkbox]').isChecked())
        }
        await page.locator('.note-content-editor[contenteditable=true]').fill(title + ' body')
        await page.locator('.note-form button[type=submit]').click()
        await panel.getByText(title + ' body',{exact:true}).waitFor()
        if (title === 'Web note') await panel.locator('.note-card__header button').click()
      }
    }
    // Read the same server history without the first browser's IndexedDB or device identity.
    await context.close()
    page = await launch(`${profile}-fresh`, { width: 390, height: 844 })
    await verify(page)
    if (fixture.reload) {
      const panel = page.getByTestId('cloud-project-read')
      await panel.locator('.document-editor-view__back').click()
      await panel.getByTestId('cloud-project-notes-select').click()
      await checkRevised(panel)
    }
  }

  assert.deepEqual(pageErrors, [])
  console.log(JSON.stringify({ pass: true, reopen: true }))
} finally {
  await context?.close()
  await vite?.close()
}
