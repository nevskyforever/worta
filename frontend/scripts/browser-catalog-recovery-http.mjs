import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer, preview } from 'vite'
import { chromium, webkit } from '@playwright/test'

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'))
const backend = process.argv[3]
const profile = process.argv[4]
const pageErrors = []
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
    vite = await preview({ logLevel: 'error', preview: options })
  } else {
    vite = await createServer({ logLevel: 'error', server: options })
    await vite.listen()
  }
  const origin = `http${options.https ? "s" : ""}://127.0.0.1:${vite.httpServer.address().port}`
  const launch = async (profilePath, viewport = { width: 1920, height: 980 }) => {
    const browser = process.env.WORTA_TEST_BROWSER === 'webkit' ? webkit : chromium
    context = await browser.launchPersistentContext(profilePath, { headless: true, viewport, ignoreHTTPSErrors: !!options.https })
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.name))
    page.setDefaultTimeout(10000)
    await page.goto(origin)
    await page.waitForURL('**/login')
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
      await page.screenshot({ path: `${process.env.WORTA_TEST_SCREENSHOTS}/${name}.png`, animations: 'disabled', mask: [page.locator('textarea[readonly]')] })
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
    }
    if (provision) {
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

  async function createProject() {
    const card = await unlock(page, true)
    await card.getByTestId('cloud-sync-setup').click()
    if (fixture.folderRoundtrip) {
      await card.getByTestId('new-folder').click()
      await page.locator('#folder-name').fill('Проза')
      await page.locator('.folder-dialog-form button[type=submit]').click()
      await card.locator('.project-folder__title').filter({hasText:'Проза'}).waitFor()
    }
    await card.getByTestId('new-project').click()
    const form = page.locator('.project-create-modal')
    await form.locator('#project-name').fill(fixture.expectedProjectName)
    if (fixture.progressRoundtrip) {
      await form.locator('#project-work-method').selectOption('app')
      await form.locator('#project-total').fill('4')
      await capture('create-project')
      const buffer = await form.locator('#project-name').screenshot()
      await form.locator('input[type=file]').setInputFiles({name:'cover.png', mimeType:'image/png', buffer})
      await page.locator('.cover-cropper__actions button').last().click()
      await form.locator('.cover-editor__thumbnail').waitFor()
    }
    await form.locator('button[type="submit"]').click()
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

  const mapFrame = panel => panel.frameLocator('.mindmap-editor__frame')
  const renameRoot = async (panel, title) => {
    const frame = mapFrame(panel)
    await frame.locator('me-root me-tpc').first().click()
    await panel.page().keyboard.press('Space')
    await frame.locator('#input-box').fill(title)
    const published = panel.page().waitForResponse(r => r.url().includes('/workspace/push?') && r.ok())
    await frame.locator('#input-box').press('Enter')
    await published
    await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
    await frame.locator('me-tpc').filter({hasText:title}).first().waitFor()
  }
  async function checkFloatingNote(panel) {
    const note = panel.locator('.note-card')
    const frame = mapFrame(panel)
    await frame.locator('.mind-elixir-toolbar.rb .nfprogress-floating-control').last().click()
    await frame.locator('#input-box').fill('Метка сюжета')
    await frame.locator('#input-box').press('Enter')
    await frame.locator('me-tpc').filter({hasText:'Метка сюжета'}).first().waitFor()
    await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
    await capture('floating-note')
    await panel.locator('.workspace-tabs button:first-child').click()
    await note.filter({hasText:'Метка сюжета'}).locator('.note-card__header button').click()
    await page.locator('#note-title').fill('Герой на карте')
    await page.locator('.note-content-editor[contenteditable=true]').fill('Изменено в списке')
    await page.locator('.note-form button[type=submit]').click()
    await note.filter({hasText:'Герой на карте'}).waitFor()
    await panel.locator('.workspace-tabs button:last-child').click()
    await frame.locator('me-tpc').filter({hasText:'Изменено в списке'}).first().waitFor()
    await panel.locator('.workspace-tabs button:first-child').click()
  }
  const saveText = async editor => {
    const id = await editor.getAttribute('data-event-id')
    await editor.getByTestId('material-save').click()
    await editor.page().locator('[data-event-id="' + id + '"]').waitFor({state:'detached', timeout:15000})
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
    }
    const navigation = pageToUse.locator(pageToUse.viewportSize().width < 600 ? '.mobile-navigation' : '#primary-navigation')
    const chooseSection = async section => {
      const link = navigation.locator(`a[href="/cloud?section=${section}"]`)
      await link.click()
      await pageToUse.waitForURL(`**/cloud?section=${section}`)
      assert.equal(await link.getAttribute('aria-current'), 'page')
    }
    await chooseSection('notes')
    assert.equal(await panel.getByTestId('cloud-document-list').count(), 0)
    // Plain notes render directly; HTML notes render in the sandboxed iframe.
    if (fixture.contentFormat === 'html') {
      const rendered = await pageToUse.frameLocator('[data-testid="cloud-note-html"]').locator('body').innerText()
      assert.ok(rendered.includes(String(fixture.expectedContent).replace(/<[^>]*>/g, '')))
    } else {
      const text = await notes.innerText()
      assert.ok(text.includes(fixture.expectedContent), `note content missing: ${text}`)
    }
    if (fixture.manuscript) {
      await chooseSection('texts')
      assert.equal(await panel.locator('.cloud-reader__notes').count(), 0)
      const editor = panel.locator('.tiptap[contenteditable="true"]')
      await editor.locator('strong').getByText(fixture.manuscript, { exact: true }).waitFor()
      assert.equal(await editor.locator('a, img, iframe').count(), 0)
      if (fixture.reload) {
        await chooseSection('notes')
        await chooseSection('texts')
        await editor.locator('strong').getByText(fixture.manuscript, { exact: true }).waitFor()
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
    await panel.getByRole('button', {name:/Revised stage$/}).click({timeout:8000})
    await panel.locator('[data-panel="notes"]').click()
    await panel.getByText('Updated note body', {exact:true}).waitFor({timeout:5000})
    await panel.getByTestId('cloud-project-notes-select').click()
    await panel.locator('[data-panel="texts"]').click()
    await panel.locator('.tiptap').getByText('Web revision').waitFor({timeout:5000})
  } else if (fixture.writingReward) {
    const panel = await open(await unlock(page), fixture.writingReward)
    await panel.getByRole('button', {name:/Web chapter$/}).click({timeout:8000})
    await panel.locator('[data-panel="game"]').click()
    const rewards = panel.locator('[data-game-event]')
    await rewards.first().waitFor({timeout:8000})
    if (await rewards.count() !== 1) throw new Error('Expected exactly one writing reward')
    const coins = await panel.getByTestId('cloud-game-coins').innerText()
    if (Number(coins.replace(/\s/g,'').replace(',','.')) !== fixture.balance) throw new Error('Wrong reward balance')
  } else if (fixture.gameAfterSale) {
    const card = await unlock(page)
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    const panel = card.getByTestId('account-game-page')
    await panel.locator('[data-game-tab="shop"]').click()
    assert.equal(await card.getByTestId('server-cloud-project-catalog').count(), 0)
    await panel.getByTestId('cloud-game-coins').filter({hasText:/72[.,]8/}).waitFor({timeout:8000})
    if (!await panel.getByTestId('game-shop').locator('button').nth(1).isDisabled()) throw new Error('Sold potion still available')
  } else if (fixture.desktopReply) {
    const panel = await open(await unlock(page), fixture.desktopReply)
    await panel.locator('[data-panel="game"]').click()
    await panel.locator('[data-game-tab="inventory"]').click()
    await panel.getByTestId('cloud-game-inventory').waitFor()
    await panel.locator('[data-game-tab="shop"]').click()
    const shop = panel.getByTestId('game-shop')
    const category = shop.locator('select')
    for (const [value, count] of [['Предметы', 12], ['Парфюм', 3], ['Зелья', 21]]) {
      await category.selectOption({value}, {timeout:8000})
      assert.equal(await shop.locator('.item-card').count(), count)
    }
    await shop.locator('button').first().click({timeout:8000})
    await panel.getByTestId('cloud-game-coins').filter({hasText:'51'}).waitFor({timeout:8000})
    await page.locator('a[href="/cloud?section=texts"]:visible').first().click()
    await panel.getByRole('button', {name:/Web chapter$/}).click({timeout:8000})
    await panel.locator('[data-panel="texts"]').click()
    await panel.locator('.tiptap').getByText('From Desktop').waitFor({timeout:6000})
    await panel.locator('[data-panel="notes"]').click()
    await panel.getByText('Desktop note', {exact:true}).waitFor({timeout:6000})
    await panel.locator('[data-panel="maps"]').click()
    await mapFrame(panel).locator('me-tpc').filter({hasText:'Desktop map'}).waitFor()
  } else if (fixture.nativePlan) {
    const panel = await open(await unlock(page), fixture.nativePlan)
    await panel.getByTestId('edit-project').click()
    const edit = page.locator('#project-edit-form')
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
    await reopened.getByTestId('edit-project').click()
    assert.equal(await page.locator('#edit-project-name').inputValue(), 'Из браузера')
  } else if (fixture.catalogReply) {
    const card = await unlock(page)
    await card.locator('.project-folder').filter({hasText:'Из Desktop'}).locator('[data-cloud-project-id]').waitFor()
  } else if (fixture.mapReply) {
    const panel = await open(await unlock(page), fixture.mapReply)
    await panel.locator('[data-panel="notes"]').click()
    await panel.locator('.note-card').filter({hasText:'Герой на карте'}).getByText('Desktop revision').waitFor()
    await panel.locator('.workspace-tabs button:last-child').click()
    await mapFrame(panel).locator('me-tpc').filter({hasText:'Desktop revision'}).first().waitFor()
  } else if (fixture.onlineProject) {
    const card = await unlock(page)
    await card.getByTestId('new-project').click()
    const form = page.locator('.project-create-modal')
    await form.locator('#project-name').fill(fixture.expectedProjectName)
    await form.locator('button[type="submit"]').click()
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
    if (fixture.catalogRoundtrip) {
      await panel.getByTestId('edit-project').waitFor()
    } else if (fixture.mapRoundtrip) {
      await panel.locator('[data-panel="notes"]').click()
      await panel.locator('.workspace-tabs button:last-child').click()
      await checkFloatingNote(panel)
    } else {
      await panel.getByTestId('create-stage').click({timeout:6000})
      const stage = panel.getByTestId('stage-editor')
      await stage.locator('input').first().fill('Web chapter')
      await stage.locator('button[type="submit"]').click()
      await stage.waitFor({state:'detached',timeout:8000})
      for (const section of ['texts','maps','notes']) {
        await panel.locator('[data-panel="' + section + '"]').click()
        if (section === 'maps') { await renameRoot(panel, 'Web maps'); continue }
        if (section === 'notes') await panel.getByTestId('create-note').click({timeout:6000})
        const editor = panel.getByTestId('material-editor')
        await editor.locator('input').first().fill('Web ' + section)
        if (section === 'texts') await editor.locator('.tiptap').fill('From Chromium')
        if (section === 'notes') await editor.locator('textarea').fill('Chapter note')
        await saveText(editor)
      }
      await context.close()
      page = await launch(profile + '-fresh')
      const fresh = await open(await unlock(page), id)
      await fresh.getByRole('button', {name:/Web chapter$/}).click({timeout:8000})
      await fresh.locator('[data-panel="texts"]').click()
      await fresh.locator('.tiptap').getByText('From Chromium').waitFor()
      await fresh.locator('[data-panel="notes"]').click()
      await fresh.getByText('Chapter note', {exact:true}).waitFor()
      await fresh.getByTestId('edit-note').click()
      await fresh.locator('textarea').fill('Revised chapter note')
      await fresh.getByTestId('material-save').click()
      await fresh.getByText('Revised chapter note', {exact:true}).waitFor()
      if (fixture.startGame) {
        await page.locator('a[href="/cloud?section=game"]:visible').first().click()
        await fresh.getByTestId('start-game').click({timeout:8000})
        await fresh.getByTestId('cloud-game-coins').waitFor({timeout:8000}).catch(async () => { throw new Error(await fresh.innerText()) })
        await context.close()
        page = await launch(profile + '-game', { width: 1680, height: 980 })
        const reopened = await open(await unlock(page), id)
        await page.locator('.sidebar-controls select').first().selectOption('ru')
        await page.locator('.sidebar-controls select').last().selectOption('dark')
        await reopened.locator('[data-panel="game"]').click()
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
    const settings = () => page.locator('a[href="/cloud?section=settings"]:visible').first().click()
    await settings()
    await page.locator('#settings-day-start').fill('04:30')
    await page.locator('#settings-motion').selectOption('reduced')
    await page.locator('#settings-theme').selectOption('dark')
    await page.locator('#settings-notification-time').fill('29')
    await page.locator('#settings-written-today').uncheck()
    const saved = page.waitForResponse(r => r.url().endsWith('/preferences') && r.request().method() === 'PUT')
    await page.locator('.settings-actions button').click()
    const response = await saved
    assert.equal(response.status(),200)
    assert.deepEqual(Object.keys(response.request().postDataJSON()).sort(), ['object','revision'])
    await page.locator('.settings-message[role=status]').waitFor()
    await context.close()
    page = await launch(profile + '-return', {width:390,height:844})
    await unlock(page)
    await settings()
    assert.equal(await page.locator('#settings-notification-time').inputValue(), '29')
    assert.equal(await page.locator('#settings-day-start').inputValue(), '04:30')
    assert.equal(await page.locator('#settings-motion').inputValue(), 'reduced')
    assert.equal(await page.locator('#settings-theme').inputValue(), 'dark')
    assert.equal(await page.locator('#settings-written-today').isChecked(), false)
    assert.ok(await page.locator('#main-content').evaluate(el => el.scrollWidth <= el.clientWidth))
  } else if (fixture.folderRoundtrip) {
    let { card, id } = await createProject()
    await page.keyboard.press('Control+n')
    await page.locator('#project-name').fill('Сборник')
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
    await card.locator('#project-status-filter').selectOption('завершен')
    await card.getByRole('button', {name:/Сбросить фильтры|Reset filters/}).click({timeout:3000})
      .catch(async e => { throw new Error(await card.innerText(), {cause:e}) })
    assert.equal(await card.locator('[data-cloud-project-id]').count(),2)
    const receipt = page.waitForResponse(r => r.url().includes('/account/push?'))
    await card.locator('.project-card__drag-handle').last().dragTo(card.locator('.project-card').first(), {steps:12})
    assert.equal((await receipt).status(),200)
    await card.locator('.project-card__drag-handle:enabled').first().waitFor()
    assert.equal(await card.locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),last)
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
    const moved = page.waitForResponse(r => r.url().includes('/account/push?'))
    await unfiled.dragTo(folder().locator('.project-card'), {steps:12})
    assert.equal((await moved).status(),200)
    await folder().locator('[data-cloud-project-id]').nth(1).waitFor()
    assert.equal(await folder().locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),id)
    page.once('dialog', d => d.accept())
    await folder().locator('.project-folder__delete').click()
    await folder().waitFor({state:'detached'})
    await tile().waitFor()
    assert.equal(await card.locator('[data-cloud-project-id]').count(),2)
    assert.equal(await card.locator('[data-cloud-project-id]').first().getAttribute('data-cloud-project-id'),id)
  } else if (fixture.progressRoundtrip) {
    let { card, id } = await createProject()
    await card.locator(`[data-cloud-project-id="${id}"]`).click({button:'right'})
    await page.getByRole('menuitem', {name:/Изменить|Edit/i}).click()
    let panel = card.getByTestId('cloud-project-read')
    const edit = page.locator('#project-edit-form')
    await edit.waitFor()
    await edit.locator('.cover-editor__thumbnail').waitFor()
    await capture('edit-project')
    assert.equal(await edit.locator('#edit-project-total').inputValue(), '4')
    await edit.locator('#edit-project-goal').fill('51000')
    await page.locator('button[form="project-edit-form"]').click()
    await edit.waitFor({state:'hidden'})
    await page.keyboard.press('Control+e')
    await edit.waitFor()
    assert.equal(await edit.locator('#edit-project-goal').inputValue(), '51000')
    await edit.locator('#edit-project-name').fill('Отмена')
    await page.locator('.workspace-dialog-modal ion-footer button').first().click()
    await edit.waitFor({state:'hidden'})
    await panel.locator('[data-panel="notes"]').click()
    await panel.locator('.new-note-button').click()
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
    await page.locator('.note-form button[type=submit]').click()
    await panel.locator('.notes-grid').getByText('Письмо').waitFor()
    await capture('notes-project')
    const note = panel.locator('.note-card')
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
    await temporary.locator('.note-card__actions > button').nth(1).click()
    await note.first().filter({hasText: 'Удалить'}).waitFor()
    page.once('dialog', dialog => dialog.accept())
    await temporary.locator('.icon-button--danger').click()
    await temporary.waitFor({state: 'detached'})
    await note.locator('.note-card__actions > button').first().click()
    await panel.locator('.notes-search input').fill('глава')
    await panel.locator('.note-card--pinned').waitFor()
    await panel.locator('.notes-search input').fill('')
    await panel.locator('.workspace-tabs button:last-child').click()
    await mapFrame(panel).locator('me-tpc').first().waitFor()
    await checkFloatingNote(panel)
    await panel.locator('.notes-back-link').click()
    await page.locator('a[href="/cloud?section=game"]:visible').first().click()
    await panel.getByTestId('start-game').click()
    await panel.getByTestId('cloud-game-coins').waitFor()
    await page.locator('a[href="/cloud"]:visible').first().click()
    panel = await open(card, id)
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
    await panel.getByTestId('archive-project').click()
    await panel.getByTestId('archive-project').filter({ hasText: /Вернуть|Restore|active/i }).click({ timeout: 5000 })
    await panel.getByTestId('archive-project').filter({ hasText: /архив|archive/i }).waitFor({ timeout: 5000 })
    await panel.getByTestId('create-stage').first().click()
    await page.locator('#stage-name').fill('Черновик')
    await page.locator('#stage-goal').fill('150')
    await page.locator('#stage-total').fill('100')
    await page.locator('#stage-work-method').selectOption('manual')
    const submit = page.locator('button[form="stage-form"]')
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
    await panel.locator('.progress-entry-fields strong').filter({ hasText: '100' }).waitFor()
    assert.equal(await panel.locator('.history-table tbody tr').count(), 0)
    await panel.getByTestId('edit-stage').first().click()
    await page.locator('#stage-total').fill('110')
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
    await panel.locator('.progress-entry-fields strong').filter({ hasText: '110' }).waitFor()
    await panel.locator('#progress-new-total').fill('130')
    await panel.locator('.progress-entry-form button[type=submit]').click()
    await panel.locator('.history-table tbody tr').filter({ hasText: '130' }).waitFor()
    await panel.locator('.history-table .positive-value').filter({ hasText: '+20' }).waitFor()
    await recordText(150)
    await recordText(140)
    await panel.locator('.history-table .negative-value').filter({ hasText: '-10' }).waitFor()
    page.once('dialog', dialog => dialog.accept())
    await panel.locator('.history-delete').first().click()
    await panel.locator('.progress-entry-fields strong').filter({ hasText: '150' }).waitFor()
    page.once('dialog', dialog => dialog.accept())
    await panel.getByTestId('complete-project').click({ timeout: 5000 })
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
    await card.locator('.note-card').filter({hasText:'Герой на карте'}).getByText('Изменено в списке').waitFor()
    assert.equal(await card.locator('.cloud-reader__stages, .web-projects__header, .web-projects__actions').count(), 0)
    await card.locator('.stage-picker select').selectOption({index: 1})
    assert.equal(await card.locator('.notes-grid').count(), 0)
    await card.locator('.notes-back-link').click()
    await card.locator('.resource-search').waitFor()
    await capture('notes-hub')
    await page.setViewportSize({width:1920, height:980})
    await page.emulateMedia({colorScheme:'dark'})
    const grid = await card.locator('.resource-grid').boundingBox()
    assert.ok(grid && Math.abs(grid.width - 1344) < 1, JSON.stringify(grid))
    await capture('notes-hub-wide')
    await card.locator('.resource-tile button').first().click()
    await card.locator('.notes-grid').waitFor()
    await capture('notes-wide')
    await card.locator('.notes-back-link').click()
    await page.setViewportSize({width:390, height:844})
    await page.locator('a[href="/cloud"]:visible').first().click()
    await card.locator('[data-cloud-project-id]').getByText(fixture.expectedProjectName, {exact:true}).waitFor()
    await card.locator('#project-search').fill('черновик')
    await card.locator('[data-cloud-project-id]').waitFor()
    await card.locator('.clear-search').click()
    assert.equal(await card.locator('#project-search').inputValue(), '')
    panel = await open(card, id)
    await panel.getByText('Черновик', {exact:true}).first().click()
    await panel.locator('.history-table tbody tr').filter({hasText:'150'}).waitFor()
    assert.equal(await panel.locator('.history-table tbody tr').count(), 2)
    await page.getByTestId('notification-trigger').click()
    await page.locator('.notification-center__item:not(.notification-center__item--unread)').first().waitFor()
    assert.equal(await page.locator('.notification-center__item:not(.notification-center__item--unread)').count(), 2)
    assert.equal(await page.locator('.notification-center__item--unread').count(), 7)
    await page.locator('.notification-center__header button').click()
    await page.setViewportSize({width:1440, height:920})
    await panel.getByTestId('cloud-project-notes-select').click()
    await panel.getByTestId('create-stage').click()
    await page.locator('#stage-name').fill('Второй этап')
    await page.locator('button[form="stage-form"]').click()
    await page.locator('button[form="stage-form"]').waitFor({state:'hidden'})
    await panel.getByTestId('cloud-project-notes-select').click()
    const toggle = panel.locator('.stage-order-toggle')
    await toggle.click()
    const stages = panel.locator('.stage-card')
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
    await frame.locator('me-tpc').filter({hasText:'✅ Черновик'}).first().waitFor()
    await frame.locator('me-tpc').filter({hasText:'Второй этап'}).first().click()
    await page.keyboard.press('Tab')
    await frame.locator('#input-box').fill('Ветка этапа')
    const stagePush = page.waitForResponse(r => r.url().includes('/workspace/push?'))
    await frame.locator('#input-box').press('Enter')
    assert.ok((await stagePush).ok())
    await panel.locator('.mindmap-editor__status').filter({ hasText: /Все изменения сохранены|All changes (are )?saved/ }).waitFor()
    await panel.locator('.stage-picker select').selectOption({label:'Второй этап'})
    await frame.locator('me-tpc').filter({hasText:'Ветка этапа'}).first().waitFor()
    assert.equal(await frame.locator('me-tpc').filter({hasText:'✅ Черновик'}).count(), 0)
  } else if (fixture.webCreate) {
    let { card, form, id } = await createProject()
    const secondName = 'Второй облачный черновик'
    await card.getByTestId('new-project').click()
    const dialog = page.locator('.project-create-modal')
    await dialog.locator('#project-name').fill(secondName)
    assert.equal(await dialog.locator('#project-name').inputValue(), secondName)
    await dialog.locator('#project-goal').fill('65432')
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
      assert.equal(await card.locator('[data-cloud-project-id]').count(), 1)
      await search.fill('')
      await card.locator('#project-sort').selectOption('name')
      const panel = await open(card, id)
      const metadata = panel.getByTestId('cloud-project-metadata')
      await metadata.getByRole('heading', { name: fixture.expectedProjectName }).waitFor()
      await metadata.getByTestId('cloud-project-empty').waitFor()
      for (const section of ['texts', 'notes', 'maps', 'game']) {
        await page.locator(`a[href="/cloud?section=${section}"]:visible`).first().click()
        if (section === 'game') {
          await panel.getByTestId('game-empty').waitFor({ timeout: 8000 })
          assert.equal(await panel.getByTestId('cloud-project-metadata').count(), 0)
          await page.locator('a[href="/cloud?section=texts"]:visible').first().click()
        } else await panel.locator(`[data-panel="${section}"][aria-pressed="true"]`).waitFor()
        if (section === 'texts') await panel.locator('.tiptap[contenteditable=true]').waitFor()
        if (section === 'maps') await panel.frameLocator('iframe').locator('me-tpc').first().waitFor()
      }
      await panel.locator('[data-panel="project"]').click()
      assert.equal(await panel.getByRole('alert').count(), 0)
      await card.getByTestId('cloud-project-switch').selectOption(secondId)
      await card.getByTestId('cloud-project-metadata').getByRole('heading', { name: secondName }).waitFor()
      await card.getByTestId('cloud-project-metadata').locator('.progress-hero strong').filter({ hasText: /65[\s,.]?432/ }).waitFor()
      if (edit) {
        await panel.getByTestId('edit-project').click()
        const plan = page.locator('#project-edit-form')
        await plan.locator('[name=no_deadline]').uncheck()
        await plan.locator('#edit-project-personal-goal').fill('321')
        await page.locator('button[form="project-edit-form"]').click()
        await plan.waitFor({state:'detached',timeout:10000})
      }
      await card.getByTestId('cloud-project-metadata').locator('.fact-card strong').filter({hasText: /321/}).waitFor()
      if (edit) {
        for (const [action, title] of [['create-stage', 'First stage'], ['edit-stage', 'First revision'], ['create-stage', 'Second stage'], ['create-stage', 'Third stage']]) {
          if (action === 'create-stage' && title !== 'First stage') await panel.getByTestId('cloud-project-notes-select').click()
          await panel.getByTestId(action).click()
          const stage = panel.getByTestId('stage-editor')
          await stage.locator('input').first().fill(title)
          await stage.locator('input[type="number"]').last().fill('16000')
          await stage.locator('button[type="submit"]').click()
          await stage.waitFor({state:'detached',timeout:10000})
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
      await panel.locator('[data-panel="texts"]').click()
      const editor = panel.getByTestId('material-editor')
      if (edit) {
        await editor.locator('.tiptap').click()
        await page.keyboard.type('Test manuscript')
        await capture('text-editor')
        await saveText(editor)
      }
      await editor.locator('.tiptap').getByText('Test manuscript').waitFor()
      await panel.locator('[data-panel="maps"]').click()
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
      await panel.locator('[data-panel="project"]').click()
      await card.getByTestId('cloud-project-back').click()
      assert.equal(await card.locator(`[data-cloud-project-id="${secondId}"]`).evaluate(button => button === document.activeElement), true)
      assert.ok(!(await card.getByTestId('server-cloud-project-catalog').innerText()).includes(id))
    }
    await card.locator('textarea[readonly] + button').click()
    await card.locator('textarea[readonly]').waitFor({ state: 'detached' })
    await page.locator('.sidebar-controls select').last().selectOption('dark')
    await page.locator('.sidebar-controls select').first().selectOption('ru')
    await verifyEmpty(true)
    const goTo = async section => {
      await page.locator(`a[href="/cloud?section=${section}"]:visible`).first().click()
    }
    for (const section of ['maps', 'notes', 'texts']) {
      await goTo(section)
      const rows = card.locator(section === 'texts' ? '.text-list button' : '.resource-tile')
      await rows.nth(1).waitFor({ timeout: 8000 })
      assert.equal(await rows.count(), 2)
      await capture(section)
      const row = rows.filter({ hasText: secondName })
      await (section === 'texts' ? row : row.locator('button')).click()
      await card.locator(`[data-panel="${section}"][aria-pressed="true"]`).waitFor({ timeout: 8000 })
      await card.getByTestId('cloud-project-back').click()
    }
    await goTo('help')
    await page.locator('.help-article').waitFor({ timeout: 8000 })
    await capture('help')
    await goTo('settings')
    await page.locator('.workspace-settings select').last().selectOption('dark')
    await page.locator('a.navigation-link[href="/cloud"]').click()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
    await capture('projects')
    const cookies = await context.cookies()
    assert.ok(cookies.some(cookie => cookie.name === '__Host-worta-session' && cookie.secure && cookie.httpOnly))
    await page.reload()
    await card.getByTestId('server-cloud-project-catalog').waitFor()
    await goTo('game')
    await card.getByTestId('game-empty').waitFor({ timeout: 8000 })
    await card.locator('.state-panel[aria-busy="true"]').waitFor({ state: 'detached' })
    // This fixture has no device declaring game reader support.
    assert.equal(await card.getByTestId('start-game').count(), 0)
    await card.getByTestId('cloud-account-lock').click()
    await card.locator('input[autocomplete=off]').waitFor()
    await page.reload()
    await card.locator('input[autocomplete=off]').waitFor()
    await capture('unlock')
    await card.getByRole('button', {name:'Выйти из аккаунта'}).click()
    await card.locator('input[autocomplete=username]').waitFor()
    await page.reload()
    await card.locator('input[autocomplete=username]').waitFor()
    assert.ok(!(await context.cookies()).some(cookie => cookie.name === '__Host-worta-session'))
    await context.close()
    page = await launch(`${profile}-fresh`, { width: 390, height: 844 })
    card = await unlock(page)
    await verifyEmpty()
  } else {
    await verify(page)
    if (fixture.reload) {
      await page.reload()
      await page.waitForURL('**/login')
      await verify(page)
    }
    if (fixture.reload) {
      const panel = page.getByTestId('cloud-project-read')
      const original = panel.getByTestId('material-editor')
      await original.locator('input').first().fill('Revised title')
      await original.locator('.tiptap strong').waitFor()
      assert.equal(await original.locator('.tiptap a').count(), 0)
      await saveText(original)
      await panel.getByTestId('cloud-project-notes-select').click()
      for (const kind of ['document', 'map']) {
        await panel.locator(`[data-panel="${kind === 'document' ? 'texts' : 'maps'}"]`).click()
        for (const title of ['Web draft', 'Web revision']) {
          if (kind === 'map') { await renameRoot(panel, title); continue }
          const editor = panel.getByTestId('material-editor')
          const eventId = await editor.getAttribute('data-event-id')
          await editor.locator('input').first().fill(title)
          if (kind === 'document') await editor.locator('.tiptap').fill(title)
          if (kind === 'document' && title === 'Web draft') {
            // Lose a successful response. Only a retry of the identical sealed event may succeed.
            const endpoint = '**/workspace/push?*'
            const sent = page.waitForRequest(endpoint)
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
            await editor.getByTestId('material-save').click()
            await editor.getByRole('alert').waitFor({timeout: 10000})
            assert.equal(await editor.locator('input').first().inputValue(), title)
            const sealed = (await sent).postData()
            assert.ok(sealed && !sealed.includes(title))
            const retry = page.waitForRequest(endpoint)
            await editor.getByTestId('material-save').click()
            assert.equal((await retry).postData(), sealed)
          } else await editor.getByTestId('material-save').click()
          await page.locator('[data-event-id="' + eventId + '"]').waitFor({state: 'detached', timeout: 15000})
        }
      }
      await panel.locator('[data-panel="notes"]').click()
      for (const [action, title] of [['create-stage', 'Web stage'], ['edit-stage', 'Revised stage']]) {
        await panel.getByTestId(action).click()
        const form = panel.getByTestId('stage-editor')
        await form.locator('input').first().fill(title)
        await form.locator('input[type="date"]').fill('2030-01-01')
        await form.locator('input[type="number"]').first().fill('321')
        await form.locator('input[type="number"]').last().fill('12345')
        await form.locator('button[type="submit"]').click()
        await form.waitFor({state: 'detached', timeout: 15000})
        await panel.getByRole('button', {name: title, exact: true}).waitFor()
      }
      await panel.locator('[data-panel="notes"]').click()
      for (const [action, title] of [['create-note', 'Web note'], ['edit-note', 'Updated note']]) {
        await panel.getByTestId(action).click()
        const form = panel.getByTestId('material-editor')
        await form.locator('input').first().fill(title)
        if (action === 'create-note') {
          await form.getByTestId('add-item').click()
          await form.locator('.branch input').last().fill('Check outline')
          await form.locator('.branch input[type="checkbox"]').check()
        } else {
          assert.equal(await form.locator('.branch input').last().inputValue(), 'Check outline')
          assert.ok(await form.locator('.branch input[type="checkbox"]').isChecked())
        }
        await form.locator('textarea').fill(title + ' body')
        await form.getByTestId('material-save').click()
        await form.waitFor({state: 'detached', timeout: 15000})
        await panel.locator('.cloud-reader__note-text').filter({hasText:title + ' body'}).waitFor()
      }
      fixture.stages.push(await panel.getByRole('button', {name: 'Revised stage', exact: true}).getAttribute('data-stage-id'))
    }
    // Read the same server history without the first browser's IndexedDB or device identity.
    await context.close()
    page = await launch(`${profile}-fresh`, { width: 390, height: 844 })
    await verify(page)
    if (fixture.reload) {
      const panel = page.getByTestId('cloud-project-read')
      await panel.getByRole('button', {name:'Revised stage', exact:true}).click()
      await panel.locator('[data-panel="notes"]').click()
      await panel.locator('.cloud-reader__note-text').filter({hasText:'Updated note body'}).waitFor()
      await panel.getByTestId('cloud-project-notes-select').click()
      await panel.locator('[data-panel="texts"]').click()
      await panel.locator('.tiptap').getByText('Web revision', { exact: true }).waitFor()
      await panel.locator('[data-panel="maps"]').click()
      await mapFrame(panel).locator('me-tpc').filter({hasText:'Web revision'}).waitFor()
    }
  }

  assert.deepEqual(pageErrors, [])
  console.log(JSON.stringify({ pass: true, reopen: true }))
} finally {
  await context?.close()
  await vite?.close()
}
