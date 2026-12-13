import { expect, it } from 'vitest'
import { BrowserDiagnostics } from './browser'
import { Diagnostics } from './service'
import type { DiagnosticEvent } from './events'

it('retains bounded allowlisted JSONL without raw payloads or unverified codes', async () => {
  const journal = new BrowserDiagnostics()
  const event = {
    schema_version: 1, subsystem: 'projects', operation: 'load', code: 'failed', severity: 'error',
    timestamp: new Date().toISOString(), correlation_id: crypto.randomUUID(),
    context: { error_code: 'PRIVATE', body: 'PRIVATE', http_status: 503 }, message: 'PRIVATE',
  } as unknown as DiagnosticEvent
  await journal.append([{ ...event, correlation_id: 'PRIVATE' }, { ...event, timestamp: 'PRIVATE' }])
  expect((await journal.stats()).count).toBe(0)
  await journal.append(Array.from({length: 520}, (_, index) => ({...event, context:{ ...event.context, count:index }})))
  expect((await journal.stats()).count).toBe(512)
  const copy = await journal.text(true)
  expect(copy).not.toContain('PRIVATE')
  const rows = copy.trim().split('\n').map(line => JSON.parse(line))
  expect(rows[0]).toMatchObject({runtime:'web', retained_events:512, included_events:100, truncated:true})
  expect(rows[1].context).toEqual({http_status:503, count:420})
  expect((await journal.text(false)).trim().split('\n')).toHaveLength(513)
  await journal.clear()
  expect(await journal.stats()).toEqual({count:0, bytes:0, last_event_at:null})
})

it('preserves application rejection and records only the technical error', async () => {
  const journal = new BrowserDiagnostics()
  const service = new Diagnostics(journal)
  const problem = new Error('PRIVATE')
  await expect(service.run('sync','map_writer',async () => { throw problem })).rejects.toBe(problem)
  await service.flush()
  const text = await journal.text(false)
  expect(text).toContain('"code":"failed"')
  expect(text).not.toContain('PRIVATE')
})
