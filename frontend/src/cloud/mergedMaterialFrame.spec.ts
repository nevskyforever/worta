// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { encodeV3DocumentPush, encodeV3MapPush, encodeV3NotePush } from '@/api/encryptedSyncV3'
import { decryptObjectBytes, encryptObjectBytes, generateAccountMasterKey } from '@/crypto'
import { mergeDocument } from '@/platform/web/webDocumentChanges'
import { frameDocumentEvent, type DocumentEvent } from './documentCodec'
import { openDocumentFrame, isDocumentDelta, type DocumentParent } from './documentDelta'
import documentExamples from './__fixtures__/documentCodecV1.json'
import { mergeMap } from '@/platform/web/webMapChanges'
import { mergeNoteChanges } from '@/platform/web/webNoteChanges'
import type { MaterialEdit } from '@/platform/web/materialAuthor'
import { frameContentNote, unframeContentNote, type ContentNoteEvent } from './contentNoteCodec'
import { frameMapEvent, unframeMapEvent, type MapEvent } from './mapCodec'
import { selectMaterialFrame } from './materialFrame'
import type { NoteSyncResolutionV2 } from './noteSyncResolutionV2Codec'
import resolutionExamples from './__fixtures__/noteSyncPlaintextV2Resolution.json'
import noteExamples from './__fixtures__/contentNoteCodecV1.json'
import mapExamples from './__fixtures__/mapCodecV1.json'

// One synthetic outline in both formats. No repeated filler paragraphs.
const outline = [
  [
    'Пристань',
    'Вера успевает на последний паром',
    'Дождь загоняет пассажиров под навес',
    'Смотритель узнаёт отцовский чемодан',
    'За кормой гаснут огни порта',
  ],
  [
    'Временный адрес',
    'Хозяйка сдаёт комнату над пекарней',
    'Первая встреча с Ладой',
    'На окне забыли полосатую варежку',
    'Записка в подкладке пальто',
  ],
  [
    'Архив',
    'В понедельник читальный зал закрыт',
    'Сторож выносит подшивку за май',
    'В газете нет объявления о пропаже',
    'Кто вырезал фотографию?',
  ],
  [
    'Старая мельница',
    'Мост смыло весенним паводком',
    'Лада показывает брод',
    'Следы на пыльной лестнице',
    'Запертая дверь на чердак',
  ],
  [
    'Ключ',
    'Вера приносит замок слесарю',
    'Заказ записан на чужое имя',
    'Поиски свидетеля на рыбном рынке',
    'Торговка вспоминает девочку в красном',
  ],
  [
    'Отлив',
    'На песке виден остов лодки',
    'Лада находит медный жетон',
    'Ссора из-за старой лжи',
    'Вера возвращается одна',
  ],
  [
    'Ночная смена',
    'Телефонный звонок в два часа',
    'Кто-то просит не трогать лодку',
    'Шаги за дверью пекарни',
    'Решение остаться до осени',
  ],
  [
    'Письмо',
    'Почтальон приносит посылку без марки',
    'На обороте снимка стоит дата',
    'Отца в тот день не было в городе',
    'Поездка на соседний остров',
  ],
  [
    'Маяк',
    'Ветер срывает ставни',
    'Смотритель отказывается говорить',
    'Лада достаёт из кармана жетон',
    'Признание под шум волн',
  ],
  [
    'Обратный рейс',
    'Остров исчезает в тумане',
    'Чемодан остаётся на причале',
    'Вера просит капитана повернуть',
    'Короткий разговор с матерью',
  ],
  [
    'Встреча',
    'На чердаке пахнет яблоками',
    'Лада открывает старый сундук',
    'Письма разложены по годам',
    'Героини договариваются о публикации',
  ],
  [
    'До первого снега',
    'Сентябрь в доме у моря',
    'Из типографии привозят первые экземпляры',
    'Пекарь ставит чайник',
    'Вера отправляет книгу без обратного адреса',
  ],
] as const
const firstEdit = ' до начала шторма'
const lastEdit = ' и закрывает почтовый ящик'

async function roundtrip(
  raw: Uint8Array,
  kind: 'note' | 'map' | 'document',
  userId: string,
  deviceId: string,
  header: Pick<MapEvent['header'], 'event_id' | 'project_id' | 'entity_id' | 'revision' | 'updated_at'>,
  base?: DocumentParent,
) {
  const parent = vi.fn(async () => base)
  const allow = vi.fn(async () => ({ compression_id1: true, document_delta_v1: true }))
  const denied = async () => ({ compression_id1: false, document_delta_v1: true })
  expect(await selectMaterialFrame(raw, denied, parent)).toBe(raw)
  const selected = await selectMaterialFrame(raw, allow, parent)
  if (!base) expect(parent).not.toHaveBeenCalled()
  expect(isDocumentDelta(selected)).toBe(!!base)
  expect(allow).toHaveBeenCalledExactlyOnceWith(!!base)
  expect(selected[11]).toBe(1)
  expect(selected.length).toBeLessThan(raw.length)
  const { event_id, project_id, entity_id, revision, updated_at } = header
  const context = { userId, projectId: project_id, entityId: entity_id, entityType: kind }
  const key = await generateAccountMasterKey()
  const send = kind === 'note' ? encodeV3NotePush : kind === 'map' ? encodeV3MapPush : encodeV3DocumentPush
  async function bodySize(frame: Uint8Array) {
    const object = await encryptObjectBytes(key, context, frame)
    const body = send(deviceId, [
      {
        event: {
          event_id,
          project_id,
          entity_id,
          revision,
          updated_at,
          entity_type: kind,
          operation: 'event',
          deleted_at: null,
        },
        object,
      },
    ])
    const opened = await decryptObjectBytes(key, context, object)
    const restored =
      kind === 'note'
        ? frameContentNote(unframeContentNote(opened))
        : kind === 'map'
          ? await frameMapEvent(await unframeMapEvent(opened))
          : await frameDocumentEvent(await openDocumentFrame(opened, parent))
    expect(Buffer.from(restored).equals(raw)).toBe(true)
    return { push: new TextEncoder().encode(body).length, stored: object.ciphertext.length + object.nonce.length }
  }
  const before = await bodySize(raw),
    after = await bodySize(selected)
  console.info(kind, {
    originalFrame: raw.length,
    compressedFrame: selected.length,
    originalPush: before,
    compressedPush: after,
  })
  expect(after.push).toBeLessThan(before.push)
  expect(after.stored).toBeLessThan(before.stored)
  return after.stored
}

it('restores a merged C17 note exactly after authorized compression and encryption', async () => {
  const envelope = structuredClone(noteExamples.examples[0]!.event) as ContentNoteEvent
  const result = structuredClone(
    resolutionExamples.examples.find((row) => row.plaintext.resolution.strategy === 'manual_merge')!.plaintext,
  ) as NoteSyncResolutionV2
  if (result.result.operation !== 'upsert') throw new Error('Expected a note')
  const base = result.result.note
  base.content_format = 'plain'
  base.content = outline
    .map(([title, ...scenes], i) => ['Глава ' + (i + 1) + '. ' + title, ...scenes].join('\n'))
    .join('\n\n')
  base.title = 'План романа «До первого снега»'
  base.tags = ['план', 'остров']
  base.checklist = outline.map(([title], i) => ({ id: 'check-' + i, text: title, checked: i < 4 }))
  const draft: Extract<MaterialEdit, { kind: 'note' }> = {
    kind: 'note',
    projectId: base.project_id,
    stageId: null,
    create: false,
    cursor: 9,
    eventId: result.header.parent_event_id,
    noteId: base.id,
    editedAt: base.created_at,
    title: base.title,
    pinned: true,
    tags: base.tags,
    checklist: base.checklist,
    content: base.content.replace(outline[0][1], outline[0][1] + firstEdit),
  }
  const remote = { ...base, content: base.content + lastEdit, tags: [...base.tags, 'финал'] }
  expect(mergeNoteChanges(base, remote, draft, result.header.updated_at)).toBe(true)
  expect(draft.content).toContain(firstEdit)
  expect(draft.content.endsWith(lastEdit)).toBe(true)
  result.result.note = { ...base, content: draft.content, tags: draft.tags, pinned: draft.pinned }
  const raw = frameContentNote({ ...envelope, event: result })
  await roundtrip(raw, 'note', envelope.account_id, envelope.device_id, result.header)
})

it('restores a merged two-parent map with linked scenes exactly after compression and encryption', async () => {
  const event = structuredClone(mapExamples.examples[0]!.event) as MapEvent
  const parents = mapExamples.examples
    .slice(1, 3)
    .map((row) => row.event.header.event_id)
    .sort()
  event.header = { ...event.header, parents, operation: 'resolution', revision: 3, generation: 3 }
  const chapters = outline.map(([topic, ...scenes], i) => ({
    id: 'chapter-' + i,
    topic,
    expanded: i === 0 || i === 11,
    children: scenes.map((text, j) => ({ id: 'scene-' + i + '-' + j, topic: String(text), children: [] })),
  }))
  const base = {
    annotations: {},
    data: {
      nodeData: { id: 'root', topic: 'До первого снега', children: chapters },
      arrows: [
        { id: 'a', from: 'scene-0-2', to: 'scene-9-1', label: 'Чемодан' },
        { id: 'b', from: 'scene-5-1', to: 'scene-8-2', label: 'Жетон' },
        { id: 'c', from: 'scene-2-3', to: 'scene-7-1', label: 'Снимок' },
      ],
    },
  }
  const left = structuredClone(base),
    right = structuredClone(base)
  left.data.nodeData.children[0]!.children[0]!.topic += firstEdit
  right.data.nodeData.children[11]!.children[3]!.topic += lastEdit
  const merged = mergeMap(base, [left, right])
  if (!merged?.annotations) throw new Error('Expected a complete map')
  expect(JSON.stringify(merged.data)).toContain(firstEdit)
  expect(JSON.stringify(merged.data)).toContain(lastEdit)
  expect(merged.data.arrows).toEqual(base.data.arrows)
  event.map = { data: merged.data, annotations: merged.annotations }
  await roundtrip(await frameMapEvent(event), 'map', event.header.account_id, event.header.device_id, event.header)
})

it.each(['outline', 'document-narrative-1048576'])(
  'restores a compressed multi-parent document and the next single-parent delta byte for byte (%s)',
  async (sample) => {
    const block = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
    const body = (content: ReturnType<typeof block>[]) => ({ type: 'doc', content })
    let blocks = outline.flat().map(block)
    if (sample !== 'outline') {
      // Use the maintained bilingual compression corpus. Its recurring sentence
      // patterns are a stress case, not an estimate for a typical manuscript.
      const path = fileURLToPath(new URL('../../../scripts/compression/corpus.mjs', import.meta.url))
      const corpus: { name: string; canonical: string }[] = JSON.parse(
        execFileSync(process.execPath, [path], { maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }),
      )
      const book = JSON.parse(corpus.find((row) => row.name === sample)!.canonical) as DocumentEvent
      blocks = book.document!.content_json.content as typeof blocks
    }
    const lastIndex = blocks.length - 1
    const left = blocks.slice(1)
    left[5] = block(blocks[6]!.content[0]!.text + firstEdit)
    const right = [...blocks, block('Эпилог')]
    right[lastIndex] = block(blocks[lastIndex]!.content[0]!.text + lastEdit)
    const merged = mergeDocument(body(blocks), [body(left), body(right)])
    expect(merged).toEqual(body([...left.slice(0, -1), right[lastIndex]!, block('Эпилог')]))
    const event = structuredClone(documentExamples.examples[0]!.event) as DocumentEvent
    const h = event.header
    Object.assign(h, {
      revision: 3,
      generation: 3,
      operation: 'resolution',
      parents: ['10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'],
    })
    event.document!.content_json = merged!
    const full = await roundtrip(await frameDocumentEvent(event), 'document', h.account_id, h.device_id, h)
    const parent = {
      document: structuredClone(event.document!),
      eventId: h.event_id,
      revision: 3,
      bootstrapId: h.bootstrap_id,
    }
    Object.assign(h, {
      revision: 4,
      generation: 4,
      operation: 'update',
      event_id: '30000000-0000-4000-8000-000000000003',
      parents: [parent.eventId],
    })
    ;(event.document!.content_json.content as unknown[])[28] = block('На пристани уже ждали.')
    const delta = await roundtrip(await frameDocumentEvent(event), 'document', h.account_id, h.device_id, h, parent)
    expect(delta).toBeLessThan(full)
  },
  20000,
)
