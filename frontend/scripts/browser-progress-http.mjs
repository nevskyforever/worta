import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'vite'
import { createInterface } from 'node:readline'
import { chromium, expect } from '@playwright/test'

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'))
const backend = process.argv[3], profile = process.argv[4]
let vite, context
const forbidden = [], recovery = [], progressPushes = []
let fault = false, corruptOnRead = 0, corruptedDigest = false
const initialCursor=fixture.items.length
try {
  vite = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: true } }); await vite.listen()
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`
  const launch = async (profilePath = profile, locale = 'en-US') => {
    context = await chromium.launchPersistentContext(profilePath, { headless: true, locale })
    await context.route(url => url.pathname.startsWith('/api/'), async route => {
      const request = route.request(), url = new URL(request.url())
      if (request.method() === 'PUT' && url.pathname.includes('capabilities') || url.pathname.endsWith('/ack') || url.pathname.startsWith('/api/v1/sync/devices/')) {
        forbidden.push(`${request.method()} ${url.pathname}`)
        return route.abort()
      }
      if (url.pathname === '/api/v3/recovery/encrypted/history') recovery.push(url.search)
      if (url.pathname === '/api/v3/sync/encrypted/push' && request.method() === 'POST') {
        assert.equal(url.searchParams.get('web_progress_version'), '1')
        progressPushes.push({ query: url.search, body: request.postDataJSON() })
      }
      if ((fault || corruptOnRead && url.searchParams.get('since') === '0') && url.pathname === '/api/v3/recovery/encrypted/history') {
        const headers = { ...request.headers() }
        // Exercise both the older full reply and the new compact reply.
        if (corruptOnRead) delete headers['x-worta-recovery-challenge']
        const response=await route.fetch({url:backend+url.pathname+url.search, headers})
        if (!response.ok() || !fault && --corruptOnRead > 0) return route.fulfill({ response })
        const envelope = await response.json(), body = envelope.page ?? envelope
        if (typeof body.items_sha256 === 'string') {
          const digest = body.items_sha256
          body.items_sha256 = (digest[0] === '0' ? '1' : '0') + digest.slice(1)
          corruptedDigest = true
        } else {
          const item=body.items.findLast(item=>item.event.entity_type==='progress')
          if(item){const raw=item.object.ciphertext;item.object.ciphertext=(raw[0]==='A'?'B':'A')+raw.slice(1)}
        }
        return route.fulfill({response,json:envelope})
      }
      // Forward unchanged requests/responses to a real loopback FastAPI server.
      return route.continue({ url: backend + url.pathname + url.search })
    })
    const page = await context.newPage(); await page.goto(origin + '/scripts/browser-cloud-account-harness.html')
    return page
  }
  let page = await launch()
  // Isolated Desktop account key provisioning via its real wrapped-key API.
  // The subsequent user flow receives only a passphrase, never this fixture key.
  await page.evaluate(async raw => {
    const crypto = await import('/src/crypto/index.ts'), { encodeBase64Url } = await import('/src/api/base64url.ts'), { accountCryptoApi } = await import('/src/api/accountCrypto.ts')
    const auth = await (await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Arthur', password: 'correct horse battery staple' }) })).json()
    const amk = Uint8Array.from(raw), recovery = await crypto.generateRecoveryKey()
    try {
      const password = await crypto.wrapAmkWithPassphrase(amk, 'document-test-passphrase'), wrapped = await crypto.wrapAmkWithRecoveryKey(amk, recovery)
      await accountCryptoApi.provision(auth.access_token, { password: { ...password, kdf: { ...password.kdf, salt: encodeBase64Url(password.kdf.salt) }, nonce: encodeBase64Url(password.nonce), ciphertext: encodeBase64Url(password.ciphertext) }, recovery: { ...wrapped, nonce: encodeBase64Url(wrapped.nonce), ciphertext: encodeBase64Url(wrapped.ciphertext) } })
    } finally { amk.fill(0); recovery.fill(0) }
  }, fixture.key)
  await context.close(); page = await launch()
  const loginAndOpen = async page => {
    await page.evaluate(() => harness.mountAccountCard())
    const card = page.locator('[data-testid="browser-cloud-account"]')
    await card.locator('input[autocomplete="username"]').fill('Arthur')
    await card.locator('input[autocomplete="current-password"]').fill('correct horse battery staple')
    await card.locator('form button[type="submit"]').click()
    await card.locator('input[autocomplete="off"]').fill('document-test-passphrase')
    await card.locator('form button[type="submit"]').click()
    await card.locator('[data-status="unlocked"]').waitFor()
    await card.locator('[data-testid="cloud-catalog-toggle"]').click()
    await card.locator(`[data-cloud-project-id="${fixture.project}"]`).click()
    const panel = card.locator('[data-testid="cloud-project-read"]')
    await panel.locator('[data-testid="cloud-notes-open"]').waitFor()
    await page.waitForFunction(() => !document.querySelector('[data-testid="cloud-notes-open"]').disabled)
    return panel
  }
  const read = async (panel, expected, refresh = true) => {
    if (refresh) await panel.locator('[data-testid="cloud-notes-open"]').click()
    if (fixture.stageId) {
      await panel.locator('[data-testid="cloud-stage-list"]').waitFor()
      await panel.locator('[data-stage-id="S1"]').click()
    }
    await Promise.race([
      panel.locator('[data-testid="cloud-progress-read"]').waitFor(),
      panel.locator('[role="alert"]').waitFor().then(async()=>{throw Error('progress recovery refused: '+await panel.locator('[role="alert"]').getAttribute('data-read-code'))}),
    ])
    assert.equal(await panel.locator('[data-testid="cloud-progress-total"]').textContent(),String(expected.total))
    assert.equal(Number((await panel.locator('[data-testid="cloud-progress-goal"]').textContent()).replace(/[ ,\u00a0\u202f]/g,'')),expected.goal)
    assert.equal(await panel.locator('[data-testid="cloud-progress-count"]').textContent(),String(expected.entries.length))
    const number = async id => Number((await panel.locator(`[data-testid="${id}"]`).textContent()).replace(/[ ,%\u00a0\u202f]/g,''))
    assert.equal(await number('cloud-progress-percent'),Math.round(expected.progress*100)/100)
    assert.equal(await number('cloud-progress-remaining'),expected.remaining)
    assert.equal(await number('cloud-progress-active-days'),new Set(expected.entries.map(row=>row.writing_day)).size)

    const rows=await panel.locator('[data-testid="cloud-progress-history"] tbody tr').evaluateAll(rows=>rows.map(row=>row.getAttribute('data-entry-id')))
    assert.deepEqual(rows,expected.entries.map(row=>row.id).reverse())
  }
  const snapshot = page => page.evaluate(async () => {
    const q = indexedDB.open('worta-web-replay')
    const db = await new Promise((ok, no) => { q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error) })
    try { return await new Promise((ok, no) => {
      const tx = db.transaction([...db.objectStoreNames]), rows = {}
      for (const name of db.objectStoreNames) { const r = tx.objectStore(name).getAll(); r.onsuccess = () => { rows[name] = r.result } }
      tx.oncomplete = () => ok(rows); tx.onabort = () => no(tx.error)
    }) } finally { db.close() }
  })
  // The project has genesis + three appends. A different stage's genesis
  // can split the target stage's history, so only its contiguous suffix rolls back.
  const owner = fixture.stageId ? `stage:${fixture.stageId}` : 'project'
  const start = fixture.items.findLastIndex(({ event }) =>
    event.entity_type !== 'progress' || event.project_id !== fixture.project || event.entity_id !== owner) + 1
  const pending = fixture.items.slice(start).map(({ event }) => event.event_id)
  const earlier = fixture.items.slice(0, start).filter(({ event }) => event.entity_type === 'progress')
  assert.equal(pending.length + earlier.filter(({ event }) => event.entity_id === owner).length, 4)
  assert.ok(pending.length >= 3)
  // Selecting a project automatically starts recovery, before the refresh
  // button becomes available. Install the fault before that first read.
  await page.evaluate(([firstId, secondId]) => {
    const add = IDBObjectStore.prototype.add, before = {}, groups = new Map()
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (this.name !== 'progressLedger') return add.call(this, value, ...args)
      const tx = this.transaction
      if (value.event_id === firstId) {
        for (const name of tx.objectStoreNames) {
          const read = tx.objectStore(name).getAll()
          read.onsuccess = () => { before[name] = read.result }
        }
      }
      const request = add.call(this, value, ...args)
      request.addEventListener('success', () => {
        if (!groups.has(tx)) groups.set(tx, [])
        groups.get(tx).push(value.event_id)
        if (value.event_id === secondId) tx.abort()
      }, { once: true })
      return request
    }
    window.finishProgressAbort = () => {
      IDBObjectStore.prototype.add = add
      return { before, groups: [...groups.values()] }
    }
  }, pending)
  const interrupted = await loginAndOpen(page)
  await interrupted.locator('[role="alert"]').waitFor()
  assert.equal(await interrupted.locator('[data-testid="cloud-progress-read"]').count(), 0)
  const rollback = await page.evaluate(() => window.finishProgressAbort())
  assert.deepEqual(rollback.groups, [...earlier.map(({ event }) => [event.event_id]), pending.slice(0, 2)])
  assert.deepEqual(await snapshot(page), rollback.before)
  assert.equal(rollback.before.replayManifest[0].applied_cursor, start)
  assert.equal(rollback.before.cursors[0].ack_cursor, 0)
  assert.deepEqual(rollback.before.inbox.slice(start).map(row => row.state), pending.map(() => 'received'))
  const committedIds = earlier.map(({ event }) => event.event_id).sort()
  assert.deepEqual(rollback.before.progressLedger.map(row => row.event_id).sort(), committedIds)
  assert.deepEqual(rollback.before.progressProjection.map(row => row.head_event_id).sort(), committedIds)

  // Change only the last ciphertext during the final server comparison.
  // A prepared group must remain pending even when the first read matched.
  corruptOnRead = 2
  await interrupted.locator('[data-testid="cloud-notes-open"]').click()
  await interrupted.locator('[role="alert"]').waitFor()
  assert.equal(corruptOnRead, 0)
  assert.deepEqual(await snapshot(page), rollback.before)

  await context.close(); page = await launch()
  // This single-page retry needs one retained-history comparison and one
  // pre-commit comparison for the whole group. Ignore tail checks and HTTP 429 retries.
  let fullReads = 0
  const countFullReads = response => {
    const url = new URL(response.url())
    if (response.ok() && url.pathname === '/api/v3/recovery/encrypted/history' && url.searchParams.get('since') === '0') fullReads++
  }
  page.on('response', countFullReads)
  let panel = await loginAndOpen(page)
  await read(panel, fixture.expected, false)
  page.off('response', countFullReads)
  assert.equal(fullReads, 2)
  const first=await snapshot(page)
  assert.equal(first.replayManifest[0].generation, rollback.before.replayManifest[0].generation)
  assert.equal(first.replayManifest[0].revision, rollback.before.replayManifest[0].revision + 1)
  assert.deepEqual(first.inbox.slice(start).map(row => row.state), pending.map(() => 'progress_proven'))
  assert.deepEqual(first.inbox.map(row=>JSON.parse(row.wire_item)),fixture.items)
  assert.equal(first.inbox[initialCursor-1].state,'progress_proven');assert.equal(first.progressLedger.length,fixture.stageId ? 5 : 4);assert.equal(first.progressProjection.length,fixture.stageId ? 2 : 1)
  assert.equal(first.replayManifest[0].applied_cursor,initialCursor);assert.equal(first.cursors[0].ack_cursor,0)
  assert.ok(!JSON.stringify(first.progressProjection).includes('base_total'))
  await read(panel,fixture.expected);assert.deepEqual(await snapshot(page),first)
  if (!fixture.stageId) {
  await context.close(); page=await launch()
  await page.evaluate(async () => {
    const req=q=>new Promise((ok,no)=>{q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)})
    const db=await req(indexedDB.open('worta-web-replay')),saved=[]
    for(const name of db.objectStoreNames){if(name.startsWith('game'))continue;const st=db.transaction(name).objectStore(name);saved.push({name,keyPath:st.keyPath,indexes:[...st.indexNames].map(n=>{const i=st.index(n);return{name:n,keyPath:i.keyPath,unique:i.unique}}),rows:await req(st.getAll())})}
    db.close();await req(indexedDB.deleteDatabase('worta-web-replay'))
    const old=indexedDB.open('worta-web-replay',9);old.onupgradeneeded=()=>{for(const entry of saved){const st=old.result.createObjectStore(entry.name,{keyPath:entry.keyPath});for(const i of entry.indexes)st.createIndex(i.name,i.keyPath,{unique:i.unique});for(const row of entry.rows)st.put(row)}}
    ;(await req(old)).close()
    const create=IDBDatabase.prototype.createObjectStore
    IDBDatabase.prototype.createObjectStore=function(name,...args){if(name==='gameProjection')throw new DOMException('test interrupted upgrade','AbortError');return create.call(this,name,...args)}
    let rejected=false
    const i=saved.find(e=>e.name==='identities').rows[0]
    try{const {openBrowserReplayStorage}=await import('/src/platform/web/replayStorage.ts');await openBrowserReplayStorage({accountId:i.local_account_id,canonicalUserId:i.canonical_user_id,deviceId:i.device_id},new AbortController().signal,()=>true)}catch{rejected=true}finally{IDBDatabase.prototype.createObjectStore=create}
    assertMigration(rejected,'migration abort not exercised')
    const unchanged=await req(indexedDB.open('worta-web-replay',9))
    assertMigration(unchanged.version===9&&!unchanged.objectStoreNames.contains('gameLedger'),'partial migration')
    for(const entry of saved){const rows=await req(unchanged.transaction(entry.name).objectStore(entry.name).getAll());assertMigration(JSON.stringify(rows)===JSON.stringify(entry.rows),'migration changed prior data')}
    unchanged.close()
    function assertMigration(value,message){if(!value)throw Error(message)}
  })
  panel=await loginAndOpen(page);await read(panel,fixture.expected)
  assert.deepEqual(await snapshot(page),first)
  assert.equal(await page.evaluate(()=>new Promise(resolve=>{const q=indexedDB.open('worta-web-replay',9);q.onerror=()=>resolve(q.error.name);q.onsuccess=()=>{q.result.close();resolve('incorrectly_opened')}})),'VersionError')
  await context.close(); page=await launch()
  await page.evaluate(async () => {
    const request = q => new Promise((resolve, reject) => { q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error) })
    const opened = await request(indexedDB.open('worta-web-replay'))
    const stores = []
    for (const name of opened.objectStoreNames) {
      const store = opened.transaction(name).objectStore(name)
      stores.push({ name, keyPath: store.keyPath, indexes: [...store.indexNames].map(name => {
        const index = store.index(name)
        return { name, keyPath: index.keyPath, unique: index.unique }
      }), rows: await request(store.getAll()) })
    }
    opened.close()
    await request(indexedDB.deleteDatabase('worta-web-replay'))
    const old = indexedDB.open('worta-web-replay', 10)
    old.onupgradeneeded = () => {
      for (const saved of stores) {
        const store = old.result.createObjectStore(saved.name, { keyPath: saved.keyPath })
        for (const index of saved.indexes) store.createIndex(index.name, index.keyPath, { unique: index.unique })
        for (const row of saved.rows) store.add(row)
      }
    }
    ;(await request(old)).close()
  })
  panel=await loginAndOpen(page);await read(panel,fixture.expected)
  assert.deepEqual(await snapshot(page),first)
  }

  const input=createInterface({input:process.stdin}),updateLine=new Promise(ok=>input.once('line',ok))
  console.log(JSON.stringify({phase:'ready_for_update'}))
  const update=JSON.parse(await updateLine);input.close()
  fault=true;await panel.locator('[data-testid="cloud-notes-open"]').click();await panel.locator('[role="alert"]').waitFor();fault=false
  assert.equal(corruptedDigest, true)
  assert.deepEqual(await snapshot(page),first);assert.equal(await panel.locator('[data-testid="cloud-progress-read"]').count(),0)
  await page.evaluate(eventId=>{
    const add=IDBObjectStore.prototype.add,put=IDBObjectStore.prototype.put
    window.mapAdd=add;window.mapPut=put;window.mapAborted=false
    IDBObjectStore.prototype.add=function(value,...args){
      if(this.name==='progressLedger'&&value.event_id===eventId){const before={};window.mapBefore=before;for(const name of this.transaction.objectStoreNames){const r=this.transaction.objectStore(name).getAll();r.onsuccess=()=>{before[name]=r.result}}}
      return add.call(this,value,...args)
    }
    IDBObjectStore.prototype.put=function(value,...args){const r=put.call(this,value,...args);if(this.name==='progressProjection'&&value.head_event_id===eventId){window.mapAborted=true;r.addEventListener('success',()=>this.transaction.abort(),{once:true})}return r}
  },update.items[initialCursor].event.event_id)
  await panel.locator('[data-testid="cloud-notes-open"]').click();await panel.locator('[role="alert"]').waitFor()
  const abort=await page.evaluate(()=>{IDBObjectStore.prototype.add=window.mapAdd;IDBObjectStore.prototype.put=window.mapPut;return {fired:window.mapAborted,before:window.mapBefore}})
  assert.equal(abort.fired,true);assert.deepEqual(await snapshot(page),abort.before)
  await context.close();page=await launch();panel=await loginAndOpen(page);await read(panel,update.expected)
  const accepted=await snapshot(page)
  assert.deepEqual(accepted.inbox.map(row=>JSON.parse(row.wire_item)),update.items)
  assert.equal(accepted.inbox[initialCursor].state,'progress_proven');assert.equal(accepted.progressLedger.length,fixture.stageId ? 6 : 5);assert.equal(accepted.progressProjection.length,fixture.stageId ? 2 : 1)
  assert.deepEqual(accepted.replayManifest[0].source_seeds,first.replayManifest[0].source_seeds)
  assert.deepEqual(accepted.projectBindings,first.projectBindings)
  assert.deepEqual(accepted.progressLedger.find(row=>row.event_id===update.items[initialCursor].event.event_id).previous_projection,first.progressProjection.find(value=>value.entity_id===(fixture.stageId?'stage:S1':'project')))
  assert.equal(accepted.cursors[0].ack_cursor,0);assert.equal(accepted.replayManifest[0].applied_cursor,initialCursor+1)
  // Independent test assertion compares the encrypted persisted snapshot with
  // the Native owner snapshot; this key is never injected into project opening.
  const projection=await page.evaluate(async({row,key})=>{
    const {decryptObjectBytes}=await import('/src/crypto/index.ts'),{decodeBase64Url}=await import('/src/api/base64url.ts')
    // Canonical account ID is already bound in persisted identity, never inferred from local alias.
    const q=indexedDB.open('worta-web-replay'),db=await new Promise((ok,no)=>{q.onsuccess=()=>ok(q.result);q.onerror=no})
    const identity=await new Promise(ok=>{const r=db.transaction('identities').objectStore('identities').getAll();r.onsuccess=()=>ok(r.result[0])});db.close()
    const amk=Uint8Array.from(key),nonce=decodeBase64Url(row.envelope.nonce),ciphertext=decodeBase64Url(row.envelope.ciphertext)
    let bytes
    try{bytes=await decryptObjectBytes(amk,{userId:identity.canonical_user_id,projectId:row.project_id,entityId:row.entity_id,entityType:'progress'},{...row.envelope,nonce,ciphertext});return JSON.parse(new TextDecoder().decode(bytes)).chain}
    finally{amk.fill(0);nonce.fill(0);ciphertext.fill(0);bytes?.fill(0)}
  },{row:accepted.progressProjection.find(value=>value.entity_id===(fixture.stageId?'stage:S1':'project')),key:fixture.key})
  assert.deepEqual(projection,update.expected.chain)
  await read(panel,update.expected);assert.deepEqual(await snapshot(page),accepted)
  await context.close();page=await launch();panel=await loginAndOpen(page);await read(panel,update.expected)
  assert.deepEqual(await snapshot(page),accepted)
  async function openWriter() {
    await context.close()
    page = await launch(profile, 'ru-RU')
    page.on('console', message => { if (message.text().startsWith('Progress save rejected:')) console.error(message.text()) })
    await page.evaluate(async project => {
      const session = harness.realSession()
      await session.login('Arthur', 'correct horse battery staple')
      await session.unlock('document-test-passphrase')
      const save = session.saveProgress.bind(session)
      session.saveProgress = (...args) => save(...args).catch(error => {
        console.error('Progress save rejected:', error?.code ?? error?.name, error?.message, error?.stack)
        throw error
      })
      window.reopenProgress = () => harness.mountProgressWorkspace(session, project)
      window.reopenProgress()
    }, fixture.project)
    if (fixture.stageId) await page.locator(`[data-stage-id="${fixture.stageId}"] .stage-open-button`).click()
    const view = page.getByTestId('cloud-progress-read')
    await view.locator('form input').waitFor()
    return view
  }
  let writer = await openWriter()
  assert.equal(await page.locator('.metric-card').count(), 13)
  const days = await page.locator('.timeline-row').count()
  assert.ok(days > 0)
  await page.locator(days === 1 ? '.progress-chart circle' : '.progress-chart polyline').waitFor()
  assert.equal(await writer.locator('.history-table tbody tr:first-child td:first-child').innerText(),
    await page.locator('.timeline-row:last-child span').first().innerText())
  assert.ok(await writer.locator('.history-table tbody tr').count() > 0)
  if (process.env.WORTA_TEST_SCREENSHOTS && fixture.stageId) {
    await page.setViewportSize({width: 1088, height: 2850})
    await page.evaluate(async () => {
      await import('/src/theme/tokens.css')
      await import('/src/theme/global.css')
      document.documentElement.dataset.theme = 'dark'
    })
    await page.locator('.timeline-layout').scrollIntoViewIfNeeded()
    await page.locator('.timeline-bars--visible').waitFor({timeout: 5000})
    for (const [section, name] of [['.progress-workspace', 'history'], ['.statistics-workspace', 'statistics']]) {
      await page.locator(section).screenshot({path: `${process.env.WORTA_TEST_SCREENSHOTS}/${name}.png`, animations: 'disabled'})
    }
  }
  await writer.locator('form input').fill('550')
  await writer.locator('form button').click()
  await Promise.race([
    page.waitForFunction(() => document.querySelector('[data-testid="cloud-progress-total"]')?.textContent === '550'),
    page.getByRole('alert').waitFor().then(() => { throw Error('Web Progress append was refused') }),
  ])
  writer = await openWriter()
  // The workspace animates its total on mount.
  await expect(writer.getByTestId('cloud-progress-total')).toHaveText('550')
  page.once('dialog', dialog => dialog.accept())
  await writer.locator('tbody tr').first().getByRole('button').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="cloud-progress-total"]')?.textContent === '475')
  writer = await openWriter()
  await expect(writer.getByTestId('cloud-progress-total')).toHaveText('475')
  assert.equal(progressPushes.length, 2)
  await page.evaluate(async()=>{
    const q=indexedDB.open('worta-web-replay'),db=await new Promise((ok,no)=>{q.onsuccess=()=>ok(q.result);q.onerror=no})
    await new Promise((ok,no)=>{const tx=db.transaction('inbox','readwrite'),s=tx.objectStore('inbox'),r=s.getAll();r.onsuccess=()=>{const row=r.result.find(r=>r.state==='progress_proven');row.progress_proof.ledger_digest='0'.repeat(64);s.put(row)};tx.oncomplete=ok;tx.onabort=no});db.close()
  })
  await page.evaluate(() => window.reopenProgress())
  await page.locator('[role="alert"][data-read-code]').waitFor()
  assert.equal(await page.locator('[role="alert"]').getAttribute('data-read-code'), 'corrupt_record')
  assert.equal(await page.getByTestId('cloud-progress-read').count(),0)
  assert.deepEqual(forbidden,[]);assert.ok(recovery.length>0)
  console.log(JSON.stringify({pass:true,progressRead:true,progressUpdate:true,reopen:true,rollback:true,corruption:true,nativeProjectionEqual:true,progressPushes}))
} finally { await context?.close();await vite?.close() }
