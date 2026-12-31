import { afterEach, describe, expect, it, vi } from 'vitest'
import { Diagnostics, type DiagnosticAdapter } from './service'
import { sanitizeContext, safeError, type DiagnosticEvent } from './events'
import { presentStatus } from './presentation'
vi.mock('@/platform/runtime', () => ({ currentPlatform: () => 'web' }))
const secret = 'PRIVATE_PASSWORD_AMK_TOKEN_DOCUMENT_SENTINEL'
function adapter() {
  const events: DiagnosticEvent[] = []
  const port: DiagnosticAdapter = {
    append: vi.fn(async batch => { events.push(...batch) }), stats: vi.fn(async () => ({count: events.length, bytes: 0, last_event_at: null})),
    text: vi.fn(async copy => JSON.stringify({copy, events})), copy: vi.fn(async () => {}), export: vi.fn(async () => true), clear: vi.fn(async () => {events.length = 0}),
  }
  return { port, events, service: new Diagnostics(port) }
}
afterEach(() => vi.useRealTimers())
describe('support diagnostic privacy and orchestration', () => {
  it('rejects all free-form context, content and secret fields at copy/export ingress', async () => {
    const h = adapter()
    const hostile = { password: secret, AMK: secret, key: secret, token: secret, Authorization: secret, nonce: secret, email: secret, username: secret, name: secret, note: secret, document: secret, payload: {text: secret}, status: secret, error_code: secret, count: 2, retry: true }
    expect(sanitizeContext(hostile)).toEqual({count: 2, retry: true})
    expect(sanitizeContext({ archived: 1, event_id: secret })).toEqual({ archived: 1 })
    expect(sanitizeContext({ archived: secret })).toEqual({})
    h.service.record('documents', 'load', 'failed', undefined, hostile, 'error')
    await h.service.copy(); await h.service.export()
    expect(JSON.stringify(h.events)).not.toContain(secret)
    expect(h.port.copy).toHaveBeenCalledWith(expect.not.stringContaining(secret))
    expect(h.port.text).toHaveBeenCalledWith(true)
    expect(h.port.export).toHaveBeenCalledOnce()
    await h.service.clear(); expect((await h.service.stats()).count).toBe(0)
  })
  it('preserves business results/errors and one correlation from request to terminal', async () => {
    const h = adapter()
    await expect(h.service.run('game', 'restore_streak', async () => 7)).resolves.toBe(7)
    const error = Object.assign(new TypeError(secret), {code: 'Validation', body: secret})
    await expect(h.service.run('game', 'restore_streak', async () => {throw error})).rejects.toBe(error)
    await h.service.flush()
    expect(h.events.map(e => e.code)).toEqual(['requested','started','succeeded','requested','started','failed'])
    expect(new Set(h.events.slice(0,3).map(e => e.correlation_id)).size).toBe(1)
    expect(new Set(h.events.slice(3).map(e => e.correlation_id)).size).toBe(1)
    expect(h.events[5]?.context).toEqual({error_code: 'Validation', error_class: 'TypeError'})
    expect(JSON.stringify(h.events)).not.toContain(secret)
    expect(safeError(new Error('metadata_import_resource_limit')).error_code).toBe('metadata_import_resource_limit')
    for (const code of ['structural_apply_failed', 'structural_parent_unknown', 'stage_scope_collision',
      'game_stage_authority_unresolved', 'game_noncommutative_conflict', 'game_unsupported_local_mutation']) {
      expect(sanitizeContext({ error_code: code, event_id: secret })).toEqual({ error_code: code })
      expect(sanitizeContext({ error_code: code + ':' + secret })).toEqual({})
    }
    for(const code of ['content_note_codec_unsupported','content_note_map_owned','content_note_unsupported_source','content_note_scope_mismatch','content_note_resource_limit']) expect(sanitizeContext({error_code:code,content:secret,title:secret,stage_name:secret})).toEqual({error_code:code})
    for(const code of ['content_note_parent_pending','unresolved_note_conflict','content_note_readers_not_ready','content_note_local_candidate']) {
      expect(safeError(new Error(code)).error_code).toBe(code)
      expect(sanitizeContext({error_code:code,title:secret,content:secret})).toEqual({error_code:code})
    }
    expect(safeError({ code: 'unsupported_history_family', message: secret })).toEqual({
      error_code: 'unsupported_history_family', error_class: 'Error',
    })
    expect(safeError(new Error(secret)).error_code).toBe('unknown_error')
    expect(safeError({code: secret, message: secret})).toEqual({error_code: 'unknown_error', error_class: 'Error'})
  })
  it('keeps only exact allowlisted rejections from native commands', () => {
    for (const code of ['document_stale_heads', 'progress_expected_head_stale', 'progress_histories_diverged', 'local_binding_unproven']) {
      expect(safeError(code).error_code).toBe(code)
      expect(safeError({ code }).error_code).toBe(code)
      expect(safeError(new Error(code)).error_code).toBe(code)
      expect(safeError(code + ':' + secret).error_code).toBe('unknown_error')
      expect(safeError(new Error(code + ':' + secret)).error_code).toBe('unknown_error')
    }
  })
  it('distinguishes unresolved, retrying and verified outcomes with one correlation', async () => {
    const h = adapter()
    const pending = { blocked: true }
    await expect(h.service.run('sync', 'sync_cycle', async id => {
      h.service.record('sync', 'retry', 'retrying', id, { step: 1 })
      h.service.failure('sync', 'conflict_resolution', 'sync_unresolved_conflict', id, { conflicts: 1, title: secret })
      return pending
    }, undefined, undefined, result => !result.blocked)).resolves.toBe(pending)
    await h.service.flush()
    expect(h.events.map(e => e.code)).toEqual(['requested', 'started', 'retrying', 'failed'])
    expect(h.events[3]?.context).toEqual({ conflicts: 1, error_code: 'sync_unresolved_conflict', error_class: 'Error' })
    h.service.record('sync', 'retry', 'recovered', h.events[3]!.correlation_id)
    await h.service.flush()
    expect(h.events.at(-1)?.code).toBe('recovered')
    expect(new Set(h.events.map(e => e.correlation_id)).size).toBe(1)
  })
  it('journals rejections without consent and never lets hostile metadata replace an outcome', async () => {
    const h = adapter()
    const error = { get code(): string { throw new Error(secret) } }
    await expect(h.service.observe('desktop_notes', 'notes', 'save', Promise.reject(error))).rejects.toBe(error)
    h.service.failure('sync', 'sync_phase', error)
    h.service.failure('sync', 'sync_phase', 'external_proposal', undefined, { get count() { throw new Error(secret) } })
    await expect(h.service.run('sync', 'retry', async () => 1, undefined, undefined, () => { throw error })).resolves.toBe(1)
    await h.service.flush()
    expect(h.events.map(e => e.code)).toEqual(['failed', 'failed', 'requested', 'started'])
    expect(h.events[0]?.context.error_code).toBe('unknown_error')
    expect(h.events[1]?.context.error_code).toBe('external_proposal')
    expect(JSON.stringify(h.events)).not.toContain(secret)
  })
  it('bounds queued failures when the previous journal write stalls', async () => {
    const h = adapter()
    await h.service.flush()
    let release!: () => void
    vi.mocked(h.port.append).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    h.service.failure('maps', 'load', 'Database')
    const first = h.service.flush()
    await Promise.resolve()
    for (let i = 0; i < 70; i++) {
      h.service.failure('settings', 'save', 'Database', undefined, { count: i })
      void h.service.flush()
    }
    release()
    await first
    expect(h.port.append).toHaveBeenCalledTimes(2)
    expect(h.events).toHaveLength(64)
    expect(h.events[0]?.context.count).toBe(6)
  })
  it('bounds batches, excludes debug, and tolerates unavailable storage without changing business outcome', async () => {
    vi.useFakeTimers(); const h = adapter()
    h.service.record('application', 'runtime_start', 'started', undefined, {}, 'debug')
    for (let i=0;i<100;i++) h.service.record('application','load','succeeded',undefined,{count:i})
    await h.service.flush(); expect(h.events).toHaveLength(64); expect(h.events[0]?.context.count).toBe(36)
    vi.mocked(h.port.append).mockRejectedValue(new Error(secret))
    await expect(h.service.run('sync','retry',async()=>42)).resolves.toBe(42)
    await expect(h.service.flush()).resolves.toBeUndefined()
    expect((await h.service.stats()).write_failed).toBe(true)
    await h.service.clear(); expect((await h.service.stats()).write_failed).toBe(false)
  })
})
describe('central friendly presentations', () => {
  it('does not request manual technical recovery or expose unrecognized inputs', () => {
    for (const code of ['sync_unresolved_error', 'sync_unresolved_conflict', 'content_note_scope_mismatch',
      'local_binding_unproven', 'content_note_resource_limit', 'game_unsupported_local_mutation', 'constructor', 'toString']) {
      const { title, description, action } = presentStatus('error', code + ':' + secret)
      expect(action).toBe('')
      expect(title + description).not.toMatch(/журнал|поддержк|повторите|отправьте|PRIVATE/)
    }
  })
  it.each([
    ['metadata','local_differs_from_authenticated','Локальные изменения ещё не подтверждены'], ['structure','published_self_echo_pending','Изменения ожидают подтверждения'],
    ['error','content_note_codec_unsupported','Эти данные пока не поддерживаются'],
    ['error','content_note_map_owned','Эти данные пока не поддерживаются'],
    ['error','content_note_unsupported_source','Эти данные пока не поддерживаются'],
    ['error','content_note_scope_mismatch','Синхронизация приостановлена'],
    ['error','local_binding_unproven','Синхронизация приостановлена'],
    ['error','content_note_resource_limit','Не удалось обработать всю историю'],
    ['error','orphan','Ожидает связанных данных'], ['error','conflict_preserved','Изменения ожидают подтверждения'],
    ['error','stale_structural_resolution','Получены новые изменения'], ['error','metadata_import_resource_limit','Не удалось обработать всю историю'],
    ['session','key_locked','Введите пароль шифрования'], ['error','future_safe_code','Не удалось завершить действие'],
  ] as const)('presents %s/%s separately from its code', (domain,code,title) => {
    const status = presentStatus(domain,code); expect(status.title).toBe(title); expect(status.title).not.toContain(code); expect(status.technicalCode).toBe(code)
    expect(status.description).toBeTruthy()
  })
  it('never asks writers to choose among versions or reports success before verification', () => {
    for (const code of ['metadata_conflict', 'catalog_conflict', 'structural_conflict', 'map_conflict_requires_resolution',
      'progress_histories_diverged', 'document_conflict', 'game_noncommutative_conflict', 'unresolved_note_conflict']) {
      const status = presentStatus('error', code + ':private-id')
      expect(status.description).toContain('автоматически объединит совместимые изменения')
      expect(status.action).toBe('')
      expect(status.technicalCode).toBe(code)
    }
    expect(presentStatus('error','local_differs_from_authenticated').description).toContain('приостановлена')
    expect(presentStatus('error','stale_structural_resolution:private-id').action).toBe('')
    expect(presentStatus('error','bad code '+secret).technicalCode).toBe('unknown_error')
  })
})
