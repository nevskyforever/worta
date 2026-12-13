// @vitest-environment node
import { expect, it } from 'vitest'
import { sealStructuralEvent } from '@/cloud/stageCodec'
import { generateAccountMasterKey } from '@/crypto'
import { openProjectMetadataEvent, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import vectors from '@/cloud/__fixtures__/projectMetadataV2.json'
import { appendWebStage, sealWebOrder, sealWebStage, type WebStructure } from './webStructure'

it('authenticates the first stage, its exact order and its metadata dependency', async () => {
  const amk = await generateAccountMasterKey()
  const { header, metadata } = vectors[0]!.event as ProjectMetadataEvent
  const device = crypto.randomUUID()
  const edit = { stageId: crypto.randomUUID(), projectId: header.project_id, cursor: 1, create: true,
    eventId: crypto.randomUUID(), orderEventId: crypto.randomUUID(), name: 'Этап', goal: 100,
    options: { work_method: 'manual', auto_freeze: true, streak_enabled: false },
    deadline: null, personalGoal: 10, updatedAt: header.updated_at }
  const { items, parentId } = await sealWebStage(amk, device, header, metadata!, undefined, edit)
  expect(parentId).toBe(header.event_id)
  const project = await openProjectMetadataEvent(amk, { account_id: header.account_id, project_id: header.project_id,
    entity_id: header.project_id, event_id: items[0]!.event.event_id }, items[0]!.object)
  expect(project.metadata?.stages_enabled).toBe(true)
  const view: WebStructure = { stages: [], order: null }
  const row = (index: number) => ({ ...items[index]!.event, device_id: device, server_sequence: index + 2 })
  const push = (index: number) => appendWebStage(amk, view, project.header, row(index), items[index]!.object)
  await expect(push(2)).rejects.toThrow()
  await expect(appendWebStage(amk, view, header, row(1), items[1]!.object)).rejects.toThrow()
  await expect(appendWebStage(amk, view, project.header, { ...row(1), device_id: crypto.randomUUID() }, items[1]!.object)).rejects.toThrow()
  await push(1)
  await push(2)
  expect(view.order?.stage_ids).toEqual([edit.stageId])
  await expect(push(1)).rejects.toThrow()
  const changed = await sealWebStage(amk, device, project.header, project.metadata!, view,
    { ...edit, create: false, eventId: crypto.randomUUID(), name: 'Правка' })
  expect(changed.parentId).toBe(edit.eventId)
  const item = changed.items[0]!
  item.object.ciphertext[0]! ^= 1
  await expect(appendWebStage(amk, view, project.header, { ...item.event, device_id: device, server_sequence: 5 }, item.object)).rejects.toThrow()
  expect(view.stages[0]?.stage).toMatchObject(edit.options)
  expect(view.stages[0]?.stage?.name).toBe(edit.name)
  const second = crypto.randomUUID()
  const next = await sealWebStage(amk, device, project.header, project.metadata!, view, {
    ...edit, stageId: second, eventId: crypto.randomUUID(), orderEventId: crypto.randomUUID(),
  })
  for (const [i, record] of next.items.entries()) {
    await appendWebStage(amk, view, project.header, { ...record.event, device_id: device, server_sequence: 5 + i }, record.object)
  }
  const desktop: WebStructure = { stages: [], order: null }
  await appendWebStage(amk, desktop, project.header, row(1), items[1]!.object)
  const secondStage = next.items[0]!
  await appendWebStage(amk, desktop, project.header, { ...secondStage.event, device_id: device, server_sequence: 4 }, secondStage.object)
  await expect(appendWebStage(amk, desktop, project.header, row(2), items[2]!.object)).rejects.toThrow()
  const capture = await sealStructuralEvent(amk, { ...view.order!, header: {
    ...view.order!.header, revision: 1, generation: 1, parent_event_ids: [], operation: 'create',
  } })
  await appendWebStage(amk, desktop, project.header, { ...row(2), event_id: view.order!.header.event_id, server_sequence: 5 }, capture)
  expect(desktop.order?.stage_ids).toEqual([edit.stageId, second])
  await expect(sealWebOrder(amk, device, project.header, view, [second, second])).rejects.toThrow()
  const order = await sealWebOrder(amk, device, project.header, view, [second, edit.stageId])
  const apply = () => appendWebStage(amk, view, project.header,
    { ...order.event, device_id: device, server_sequence: 7 }, order.object)
  await apply()
  expect(view.stages.map(stage => stage.header.entity_id)).toEqual([second, edit.stageId])
  await expect(apply()).rejects.toThrow()
})
