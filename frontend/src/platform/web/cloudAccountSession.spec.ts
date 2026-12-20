import { describe, expect, it, vi } from 'vitest'
import type { LegalDocument, LegalDocumentStatus } from '@/api/legalDocuments'
import { cloudProjectsApi } from '@/api/cloudProjects'
import { encryptedSyncV3Api } from '@/api/encryptedSyncV3'
import { ApiError } from '@/api/client'
import type { UserAuthTransport } from '@/api/userAuth'
import { NormalUserAuthRuntime, StaleAuthContextError } from '@/auth/userAuth'
import { BrowserCloudAccountSession } from './cloudAccountSession'

const document = {
  document_id: 'wotra.beta_terms',
  document_type: 'beta_terms' as const,
  revision: 'private-beta-warning-1',
  content_checksum: 'a'.repeat(64),
  language: 'ru' as const,
  title: 'Закрытое тестирование WORTA',
  content: 'Возможны ошибки и потеря данных.',
  mandatory: true,
  requires_explicit_acceptance: true,
  accepted: false,
}

function authRuntime(): NormalUserAuthRuntime {
  const transport: UserAuthTransport = {
    login: vi.fn(async () => ({ access_token: 'access', refresh_token: 'refresh', access_expires_in: 60 })),
    refresh: vi.fn(async () => ({ access_token: 'access-2', refresh_token: 'refresh-2', access_expires_in: 60 })),
    me: vi.fn(async () => ({
      id: '00000000-0000-0000-0000-000000000101', username: 'writer',
      email: 'writer@example.test', email_verified: true, role: 'user', status: 'active', created_at: 'now',
    })),
    logout: vi.fn(async () => undefined),
  }
  return new NormalUserAuthRuntime(transport)
}

describe('aggregate foreground activity', () => {
  const policy: LegalDocument = {
    ...document, document_id: 'wotra.privacy_policy', document_type: 'privacy_policy',
    mandatory: false, requires_explicit_acceptance: false, content: 'Published privacy policy.',
  }
  const accepted = { ...document, accepted: true }
  const current: LegalDocumentStatus = {
    activity_mode: 'aggregate_v2', documents: [accepted, policy], missing_required_document_ids: [],
  }

  type ServerStatus = Omit<LegalDocumentStatus, 'activity_mode'> & { activity_mode?: string | null }

  async function unlocked(legalStatus: ServerStatus = current) {
    const auth = authRuntime()
    await auth.login('writer', 'password')
    const session = new BrowserCloudAccountSession({ auth })
    const keys = { leaseForAccount: () => ({ isCurrent: () => true }), dispose: vi.fn() }
    Object.assign(session, { legalStatus, identity: { local_account_id: 'local-account', device_id: 'test-device' }, keys })
    return { session, auth, keys }
  }

  it('requires explicit server support, a published policy and all mandatory confirmations', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    try {
      const legacy = { documents: current.documents, missing_required_document_ids: [] }
      const invalid: ServerStatus[] = [
        legacy, { ...current, activity_mode: null }, { ...current, activity_mode: 'aggregate_v1' },
        { ...current, missing_required_document_ids: [document.document_id] },
        { ...current, documents: [document, policy] }, { ...current, documents: [accepted] },
        { ...current, documents: [policy] }, { ...current, documents: [accepted, policy, policy] },
        { ...current, documents: [accepted, { ...policy, content: ' ' }] },
        { ...current, documents: [accepted, { ...policy, document_id: 'old.policy' }] },
        { ...current, documents: [accepted, { ...policy, document_type: 'personal_data_consent' }] },
      ]
      for (const legal of invalid) {
        const { session } = await unlocked(legal)
        expect(session.aggregateActivityAvailable).toBe(false)
        expect(session.startActivity()).toBeUndefined()
        await session.recordActivity(new AbortController().signal)
        await session.dispose()
      }
      expect(fetch).not.toHaveBeenCalled()
    } finally { fetch.mockRestore() }
  })

  it('sends an empty authorized POST, with no cookie, event data, identifiers or query string', async () => {
    const { session } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    try {
      expect(session.aggregateActivityAvailable).toBe(true)
      const signal = session.startActivity()!
      expect(fetch).not.toHaveBeenCalled()
      await session.recordActivity(signal)
      expect(fetch).toHaveBeenCalledTimes(1)
      const [url, options] = fetch.mock.calls[0]!
      expect(url).toMatch(/\/api\/v1\/account\/activity\/aggregate$/)
      expect(options).toMatchObject({ method: 'POST', credentials: 'omit', body: '{}', referrerPolicy: 'no-referrer' })
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer access')
    } finally {
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('keeps the one-minute limit across visibility changes and ignores superseded listeners', async () => {
    const { session } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }))
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T12:01:00Z'))
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      const previous = session.startActivity()!
      await session.recordActivity(previous)
      session.stopActivity()
      expect(previous.aborted).toBe(true)
      const next = session.startActivity()!
      clock.mockReturnValue(59_999)
      await session.recordActivity(next)
      expect(fetch).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(60_000)
      await session.recordActivity(previous)
      expect(fetch).toHaveBeenCalledTimes(1)
      await session.recordActivity(next)
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      wall.mockRestore()
      clock.mockRestore()
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('does not apply the previous account rate limit to the next user in the tab', async () => {
    const { session, auth, keys } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }))
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T12:01:00Z'))
    try {
      await session.recordActivity(session.startActivity()!)
      await auth.login('another', 'password')
      Object.assign(session, { legalStatus: current, identity: { local_account_id: 'another', device_id: 'test-device' }, keys })
      await session.recordActivity(session.startActivity()!)
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      wall.mockRestore()
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('counts input on both sides of a five-minute UTC boundary, then throttles within the new interval', async () => {
    const { session } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }))
    const start = Date.parse('2026-12-20T12:04:59Z')
    const wall = vi.spyOn(Date, 'now').mockReturnValue(start)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      const signal = session.startActivity()!
      for (const [elapsed, reports] of [[0, 1], [999, 1], [2_000, 2], [61_999, 2], [62_000, 3]] as const) {
        wall.mockReturnValue(start + elapsed)
        clock.mockReturnValue(elapsed)
        await session.recordActivity(signal)
        expect(fetch).toHaveBeenCalledTimes(reports)
      }
    } finally {
      wall.mockRestore()
      clock.mockRestore()
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('requires fresh input when a token renewal runs past the five-minute boundary', async () => {
    const { session, auth } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-20T12:04:59Z'))
    vi.spyOn(auth, 'authorized').mockImplementationOnce(async request => {
      wall.mockReturnValue(Date.parse('2026-12-20T12:05:00Z'))
      return { context: auth.requireContext(), value: await request('renewed') }
    })
    try {
      const signal = session.startActivity()!
      await session.recordActivity(signal)
      expect(fetch).not.toHaveBeenCalled()
      await session.recordActivity(signal)
      expect(fetch).toHaveBeenCalledOnce()
    } finally {
      wall.mockRestore()
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('does not send anything on closing a tab and discards a pending authorization', async () => {
    const { session, auth } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const signal = session.startActivity()!
    vi.spyOn(auth, 'authorized').mockImplementationOnce(async request => {
      const context = auth.requireContext()
      window.dispatchEvent(new Event('pagehide'))
      return { context, value: await request('renewed') }
    })
    try {
      await session.recordActivity(signal)
      expect(signal.aborted).toBe(true)
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('aborts in-flight activity on lock and removes listeners on account change and sign-out', async () => {
    const { session, auth, keys } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
      await new Promise<void>(resolve => options?.signal?.addEventListener('abort', () => resolve()))
      return new Response(null, { status: 204 })
    })
    try {
      const beforeLock = session.startActivity()!
      const operation = session.recordActivity(beforeLock)
      expect(fetch).toHaveBeenCalledOnce()
      await session.lock()
      await operation
      expect(beforeLock.aborted).toBe(true)
      expect(session.startActivity()).toBeUndefined()
      Object.assign(session, { keys })
      const beforeChange = session.startActivity()!
      await auth.login('another', 'password')
      expect(beforeChange.aborted).toBe(true)
      expect(session.aggregateActivityAvailable).toBe(false)
      await session.recordActivity(beforeChange)
      expect(fetch).toHaveBeenCalledOnce()
      const other = await unlocked()
      const beforeLogout = other.session.startActivity()!
      await other.session.logout()
      expect(beforeLogout.aborted).toBe(true)
      await other.session.dispose()
    } finally {
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it('rechecks the authenticated document set after token renewal, even when both sets allow aggregation', async () => {
    const { session, auth } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
    const signal = session.startActivity()!
    const authorize = vi.spyOn(auth, 'authorized').mockImplementationOnce(async request => {
      Object.assign(session, { legalStatus: { ...current, documents: [accepted, { ...policy, revision: 'new' }] } })
      return { context: auth.requireContext(), value: await request('renewed') }
    })
    try {
      await session.recordActivity(signal)
      expect(authorize).toHaveBeenCalledOnce()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      fetch.mockRestore()
      await session.dispose()
    }
  })

  it.each([404, 409, 451])('stops after HTTP %s without falling back or disrupting writing', async status => {
    const { session } = await unlocked()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ detail: { code: 'legal_document_version_changed' } }), { status },
    ))
    try {
      const signal = session.startActivity()!
      await expect(session.recordActivity(signal)).rejects.toMatchObject({ status })
      expect(signal.aborted).toBe(true)
      expect(session.startActivity()).toBeUndefined()
      await session.recordActivity(signal)
      expect(fetch).toHaveBeenCalledOnce()
      expect(session.status).toBe('unlocked')
    } finally {
      fetch.mockRestore()
      await session.dispose()
    }
  })
})

describe('browser cloud legal gate', () => {
  it('checks current documents after login and opens protected storage only after acceptance', async () => {
    const pending: LegalDocumentStatus = {
      documents: [document], missing_required_document_ids: [document.document_id],
    }
    const accepted: LegalDocumentStatus = {
      documents: [{ ...document, accepted: true }], missing_required_document_ids: [],
    }
    const legalTransport = {
      status: vi.fn(async () => pending),
      accept: vi.fn(async () => accepted),
    }
    const cryptoTransport = { get: vi.fn(async () => ({
      provisioned: true as const,
      password: { crypto_version: 1, wrapping_version: 1, kdf: { kdf_version: 1, algorithm: 'argon2id13', salt: '', opslimit: 2, memlimit: 1 }, nonce: '', ciphertext: '' },
      recovery: null,
    })) }
    const storage = {
      read: vi.fn(async () => ({
        local_account_id: 'local-account', device_id: '00000000-0000-4000-8000-000000000102',
      })),
      close: vi.fn(async () => undefined),
    }
    const openStorage = vi.fn(async () => storage)
    const session = new BrowserCloudAccountSession({
      auth: authRuntime(), legalTransport,
      cryptoTransport,
      openStorage: openStorage as never,
    })

    expect(await session.login('writer', 'password', 'ru')).toBeNull()
    expect(session.status).toBe('legal_required')
    expect(session.legalDocuments).toEqual([document])
    await expect(session.listCloudProjects()).rejects.toBeInstanceOf(StaleAuthContextError)
    expect(cryptoTransport.get).not.toHaveBeenCalled()
    expect(openStorage).not.toHaveBeenCalled()

    await session.acceptLegalDocuments('ru', [{
      document_id: document.document_id,
      revision: document.revision,
      content_checksum: document.content_checksum,
      language: document.language,
    }])
    expect(legalTransport.accept).toHaveBeenCalledOnce()
    expect(cryptoTransport.get).toHaveBeenCalledOnce()
    expect(openStorage).toHaveBeenCalledOnce()
    expect(session.status).toBe('authenticated')
    await session.dispose()
  })

  it('fetches only the server catalog after legal acceptance and discards a response after logout', async () => {
    const cryptoTransport = { get: vi.fn(async () => ({
      provisioned: true as const,
      password: { crypto_version: 1, wrapping_version: 1, kdf: { kdf_version: 1, algorithm: 'argon2id13', salt: '', opslimit: 2, memlimit: 1 }, nonce: '', ciphertext: '' },
      recovery: null,
    })) }
    const storage = { read: vi.fn(async () => ({ local_account_id: 'local-account', device_id: '00000000-0000-4000-8000-000000000102' })), close: vi.fn(async () => undefined) }
    const session = new BrowserCloudAccountSession({ auth: authRuntime(), cryptoTransport,
      legalTransport: { status: vi.fn(async () => ({ documents: [], missing_required_document_ids: [] })), accept: vi.fn() } as never,
      openStorage: vi.fn(async () => storage) as never })
    const list = vi.spyOn(cloudProjectsApi, 'list')
    list.mockResolvedValueOnce({ cloud_project_ids: ['server-owned-id'], cloud_project_count: 1, max_cloud_projects: 8 })
    await session.login('writer', 'password', 'ru')
    await expect(session.listCloudProjects()).resolves.toEqual({ cloud_project_ids: ['server-owned-id'], cloud_project_count: 1, max_cloud_projects: 8 })
    expect((await session.diagnostics.stats()).count).toBe(3)
    expect(list).toHaveBeenCalledOnce()
    expect(list.mock.calls[0]![0]).toBe('access')

    let release!: (value: { cloud_project_ids: string[]; cloud_project_count: number; max_cloud_projects: number }) => void
    list.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const pending = session.listCloudProjects()
    const revoked = vi.fn(() => { expect(session.currentIdentity).toBeNull() })
    const unsubscribe = session.onRevoked(revoked)
    await session.logout()
    expect(revoked).toHaveBeenCalledOnce()
    unsubscribe()
    release({ cloud_project_ids: ['stale-user-id'], cloud_project_count: 1, max_cloud_projects: 8 })
    await expect(pending).rejects.toBeInstanceOf(StaleAuthContextError)
    expect((await session.diagnostics.stats()).count).toBe(0)
    await session.dispose()
  })

  it('invalidates a catalog session on 401 and preserves the authenticated session on 403', async () => {
    const cryptoTransport = { get: vi.fn(async () => ({ provisioned: true as const,
      password: { crypto_version: 1, wrapping_version: 1, kdf: { kdf_version: 1, algorithm: 'argon2id13', salt: '', opslimit: 2, memlimit: 1 }, nonce: '', ciphertext: '' }, recovery: null })) }
    const storage = { read: vi.fn(async () => ({ local_account_id: 'local-account', device_id: '00000000-0000-4000-8000-000000000102' })), close: vi.fn(async () => undefined) }
    const session = new BrowserCloudAccountSession({ auth: authRuntime(), cryptoTransport,
      legalTransport: { status: vi.fn(async () => ({ documents: [], missing_required_document_ids: [] })), accept: vi.fn() } as never,
      openStorage: vi.fn(async () => storage) as never })
    const list = vi.spyOn(cloudProjectsApi, 'list')
    await session.login('writer', 'password', 'ru')
    list.mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'unauthorized'))
    await expect(session.listCloudProjects()).rejects.toMatchObject({ status: 401 })
    expect(session.status).toBe('logged_out')

    await session.login('writer', 'password', 'ru')
    list.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'forbidden'))
    await expect(session.listCloudProjects()).rejects.toMatchObject({ status: 403 })
    expect(session.status).toBe('authenticated')
    await session.dispose()
  })
})

describe('checks on opening a verified Web project', () => {
  const gate = { map: true, document: true, stage: true, note: true }
  function workspace() {
    const session = new BrowserCloudAccountSession({ auth: authRuntime() })
    const signal = new AbortController().signal
    const check = vi.fn()
    Object.assign(session, { unlockedSync: () => ({
      signal, scope: { deviceId: crypto.randomUUID(), canonicalUserId: crypto.randomUUID() }, check,
      request: (send: (token: string) => Promise<unknown>) => send('test'),
    }) })
    const materials = vi.spyOn(encryptedSyncV3Api, 'materialCapabilities').mockResolvedValue(gate)
    const progress = vi.spyOn(encryptedSyncV3Api, 'webProgressWriteReady').mockResolvedValue(true)
    const game = vi.spyOn(encryptedSyncV3Api, 'gameReaderGate').mockResolvedValue({ ready: true, missing_devices: 0 })
    return { session, signal, check, materials, progress, game }
  }
  it('starts fresh probes together, keeps failed probes closed and discards results on revocation', async () => {
    const { session, signal, check, materials, progress, game } = workspace()
    let release!: () => void
    materials.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(gate) }))
    try {
      const result = session.workspaceCapabilities(signal)
      expect(progress).toHaveBeenCalledOnce()
      expect(game).toHaveBeenCalledOnce()
      release()
      expect(await result).toEqual({ gate, progressReady: true, gameReady: true })
      progress.mockRejectedValueOnce(new Error('offline'))
      game.mockRejectedValueOnce(new Error('offline'))
      expect(await session.workspaceCapabilities(signal)).toEqual({ gate, progressReady: false, gameReady: false })
      check.mockImplementationOnce(() => { throw new StaleAuthContextError() })
      await expect(session.workspaceCapabilities(signal)).rejects.toBeInstanceOf(StaleAuthContextError)
      expect(materials).toHaveBeenCalledTimes(3)
      expect(progress).toHaveBeenCalledTimes(3)
      expect(game).toHaveBeenCalledTimes(3)
    } finally { vi.restoreAllMocks(); await session.dispose() }
  })

  it('registers missing readers in dependency order and rechecks every declaration', async () => {
    const { session, signal, materials, progress, game } = workspace()
    materials.mockResolvedValueOnce({ ...gate, map: false })
    progress.mockResolvedValueOnce(false)
    game.mockResolvedValueOnce({ ready: false, missing_devices: 1 })
    const calls: string[] = []
    for (const kind of ['note', 'document', 'map', 'progress', 'game'] as const) {
      vi.spyOn(encryptedSyncV3Api, `${kind}ReaderCapabilities`).mockImplementation(async () => { calls.push(kind) })
    }
    try {
      const result = await session.workspaceCapabilities(signal)
      expect(calls).toEqual(['note', 'document', 'map', 'progress', 'game'])
      expect(result).toEqual({ gate, progressReady: true, gameReady: true })
      expect(materials).toHaveBeenCalledTimes(2)
      expect(progress).toHaveBeenCalledTimes(3)
      expect(game).toHaveBeenCalledTimes(2)
    } finally { vi.restoreAllMocks(); await session.dispose() }
  })
})

describe('project pause confirmation', () => {
  it('reconciles an ambiguous write and rejects a different server selection', async () => {
    const session = new BrowserCloudAccountSession({ auth: authRuntime() })
    const signal = new AbortController().signal
    Object.assign(session, { unlockedSync: () => ({
      signal, scope: { deviceId: 'device' }, check: vi.fn(),
      request: (send: (token: string) => Promise<unknown>) => send('test'),
    }) })
    const put = vi.spyOn(encryptedSyncV3Api, 'setProjectPaused')
      .mockRejectedValueOnce(new ApiError(503, 'unavailable', ''))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError(403, 'denied', ''))
    const get = vi.spyOn(encryptedSyncV3Api, 'projectPauses').mockResolvedValue(['one'])
    try {
      await expect(session.changeProjectPause('one', true, signal)).resolves.toEqual(['one'])
      expect(put).toHaveBeenCalledWith('test', 'device', 'one', true, signal)
      await expect(session.changeProjectPause('one', false, signal)).rejects.toMatchObject({code: 'server_changed'})
      await expect(session.changeProjectPause('one', false, signal)).rejects.toMatchObject({status: 403})
      expect(get).toHaveBeenCalledTimes(2)
    } finally {
      put.mockRestore()
      get.mockRestore()
    }
  })
})

describe('material save across account changes', () => {
  const prior = {
    projectId: 'owner', cursor: 9, planHead: { epoch: 1, header: { event_id: 'plan' } },
    structure: { stages: [], order: null }, progressHeads: [],
    materials: { heads: [{ event_id: 'parent', entity_type: 'map' }] },
  }
  it.each([
    { materials: { heads: [{ event_id: 'other-map', entity_type: 'map' }] } },
    { materials: { heads: [] } },
    { planHead: { ...prior.planHead, epoch: 2 } },
    { planHead: { ...prior.planHead, header: { event_id: 'updated' } } },
    { structure: { stages: [{ id: 'new' }], order: null } },
    { progressHeads: [{ event_id: 'record' }] },
  ])('rejects changed project state before sealing %j', async change => {
    const session = new BrowserCloudAccountSession({ auth: authRuntime() })
    const signal = new AbortController().signal
    const use = vi.fn(), request = vi.fn()
    Object.assign(session, {
      unlockedSync: () => ({ signal, check: vi.fn(), lease: { use }, request }),
      readCloudProject: async () => ({ ...prior, ...change, cursor: 10 }),
      materialCapabilities: async () => ({ map: true }),
    })
    await expect(session.saveWebMaterial({
      projectId: prior.projectId, kind: 'map', eventId: 'mine', cursor: prior.cursor, stageId: null, data: {},
    }, signal, [], prior as unknown as import('./cloudRead').BrowserCloudProjectRead))
      .rejects.toMatchObject({code: 'server_changed'})
    expect(use).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })
})

describe('recovered combined maps', () => {
  it('requires an authenticated echo for every stage in the same submission', async () => {
    const session = new BrowserCloudAccountSession({ auth: authRuntime() })
    const signal = new AbortController().signal
    const edit = (stageId: string) => ({
      projectId: 'novel', stageId, cursor: 9, eventId: 'event-' + stageId,
      kind: 'map' as const, data: { title: stageId }, annotations: { node: { note_id: stageId } },
    })
    const first = edit('one'), second = edit('two')
    const maps = [first, second].map(item => ({ event_id: item.eventId, stage_id: item.stageId,
      data: item.data, annotations: item.annotations }))
    const rows = maps.map((map, i) => ({ event_id: map.event_id, server_sequence: 10 + i,
      state: 'map_proven', wire_item: JSON.stringify({ event: { device_id: 'device' } }) }))
    Object.assign(session, {
      unlockedSync: () => ({ signal, scope: { deviceId: 'device' }, check: vi.fn() }),
      readRecoveryProject: async () => ({ cursor: 11, maps }),
    })
    const replay = await import('./replayStorage')
    const publishMaterial = vi.fn()
    const open = vi.spyOn(replay, 'openBrowserReplayStorage').mockResolvedValue({
      publishMaterial, close: vi.fn(), read: async () => ({ manifest: { applied_cursor: 11 }, rows }),
    } as unknown as import('./replayStorage').ReplayStorage)
    try {
      await expect(session.saveMaterial(first, signal, [first])).rejects.toMatchObject({code: 'server_changed'})
      expect(publishMaterial).not.toHaveBeenCalled()
      await expect(session.saveMaterial(first, signal, [second])).resolves.toMatchObject({ maps })
      expect(publishMaterial).toHaveBeenCalledTimes(1)
      expect(publishMaterial.mock.calls[0]!.slice(2)).toEqual([first, [second]])
      rows[1]!.server_sequence++
      await expect(session.saveMaterial(first, signal, [second])).rejects.toMatchObject({code: 'unsupported_history'})
      rows[1]!.server_sequence--
      maps.pop()
      await expect(session.saveMaterial(first, signal, [second])).rejects.toMatchObject({code: 'server_changed'})
    } finally {
      open.mockRestore()
      await session.dispose()
    }
  })
})
