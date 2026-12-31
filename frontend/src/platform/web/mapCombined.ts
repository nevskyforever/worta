import { canonical } from '@/cloud/projectMetadataCodec'
import type { JsonObject } from '@/types/notes'
import type { BrowserProjectMap } from './mapApply'

type Stage = { id: string; name: string; status: string }
type Branch = JsonObject & { id: string; topic: string; children: Branch[] }
type Drawing = JsonObject & { nodeData: Branch; arrows: JsonObject[]; summaries: JsonObject[] }
const connections = ['arrows', 'summaries'] as const
const copy = (value: JsonObject): Drawing => JSON.parse(JSON.stringify(value))
function invalid(): never { throw new Error('invalid_combined_map') }

// Match mindmap::has_content, including formatting on an otherwise empty root.
function hasStageContent(source: Drawing, name: string) {
  const root = source.nodeData
  if (root.topic !== name || root.children.length) return true
  if (['arrows', 'summaries', 'freeNodes', 'nfprogressFloatingItems', 'nfprogressFloatingLinks']
    .some(key => Array.isArray(source[key]) && source[key].length)) return true
  return Object.entries(root).some(([key, value]) => {
    if (['id', 'topic', 'children', 'root', 'expanded', 'direction'].includes(key)) return false
    if (value === null || value === '') return false
    return typeof value !== 'object' || Object.keys(value).length > 0
  })
}

// The stage markers are transient. Only authenticated source IDs may be restored.
export function combineMaps(project: JsonObject, stages: Stage[], maps: BrowserProjectMap[]) {
  const data = copy(project)
  const sources = new Map<string, Drawing>()
  const originals = new Map<string, string>()
  let emptyCompleted = false
  for (const key of connections) data[key] ??= []
  for (const stage of stages) {
    const source = copy((maps.find(m => m.stage_id === stage.id)?.data as JsonObject | undefined)
      ?? { nodeData: { id: 'stage-map-' + stage.id, topic: stage.name, children: [] } })
    sources.set(stage.id, source)
    const locked = stage.status === 'завершен'
    const ids = new Map<string, string>()
    function branch(node: Branch, root = false): Branch {
      const id = 'nfprogress-stage-' + stage.id + (root ? '' : '-' + node.id)
      ids.set(node.id, id)
      originals.set(id, node.id)
      const result: Branch = { ...node, id, nfprogressStageId: stage.id, nfprogressSourceId: node.id,
        children: node.children.map(child => branch(child)) }
      delete result.root
      if (locked) result.nfprogressReadOnly = true
      if (root) {
        result.nfprogressStageRoot = true
        result.topic = (locked && !node.topic.startsWith('✅ ') ? '✅ ' : '') + stage.name
        if (locked && !hasStageContent(source, stage.name)) {
          result.nfprogressEmptyStageMap = true
          emptyCompleted = true
        }
      }
      return result
    }
    data.nodeData.children.push(branch(source.nodeData, true))
    for (const key of connections) for (const ref of source[key] ?? []) {
      const fields = key === 'arrows' ? ['from','to'] : ['parent']
      if (!fields.every(field => ids.has(String(ref[field])))) continue
      const id = (key === 'arrows' ? 'nfprogress-arrow-' : 'nfprogress-summary-') + stage.id + '-' + ref.id
      originals.set(id, String(ref.id))
      const item: JsonObject = { ...ref, id, nfprogressStageId: stage.id }
      for (const field of fields) item[field] = ids.get(String(ref[field]))!
      data[key].push(item)
    }
  }

  function split(value: JsonObject) {
    const main = copy(value)
    const result = new Map<string | null, Drawing>([[null, main]])
    const owners = new Map<string, string | null>()
    function restore(node: Branch, owner: string | null): Branch {
      const visibleId = node.id
      if (node.nfprogressStageId && node.nfprogressStageId !== owner) invalid()
      owners.set(visibleId, owner)
      node.id = originals.get(visibleId) ?? visibleId
      for (const key of ['nfprogressStageId','nfprogressStageRoot','nfprogressReadOnly','nfprogressSourceId','nfprogressEmptyStageMap']) delete node[key]
      node.children = node.children.map(child => restore(child, owner))
      return node
    }
    main.nodeData.children = main.nodeData.children.filter(node => {
      if (!node.nfprogressStageRoot) return true
      const id = String(node.nfprogressStageId)
      const source = sources.get(id)
      if (!source || result.has(id) || node.id !== 'nfprogress-stage-' + id) invalid()
      const part = copy(source)
      part.nodeData = restore(node, id)
      part.nodeData.topic = source.nodeData.topic
      if (source.nodeData.root !== undefined) part.nodeData.root = source.nodeData.root
      // A stage's free nodes stay in the source map. Retain their hidden
      // arrows unless a visible endpoint was removed in the combined view.
      const retained = new Set<string>()
      function collect(node: Branch) {
        retained.add(node.id)
        node.children.forEach(collect)
      }
      collect(part.nodeData)
      if (Array.isArray(part.freeNodes)) (part.freeNodes as Branch[]).forEach(collect)
      part.arrows = (part.arrows ?? []).filter(ref =>
        !originals.has('nfprogress-arrow-' + id + '-' + ref.id)
        && retained.has(String(ref.from)) && retained.has(String(ref.to)))
      part.summaries = (part.summaries ?? []).filter(ref =>
        !originals.has('nfprogress-summary-' + id + '-' + ref.id) && retained.has(String(ref.parent)))
      result.set(id, part)
      return false
    })
    if (result.size !== stages.length + 1) invalid()
    restore(main.nodeData, null)
    for (const key of connections) {
      const refs = main[key] ?? []
      main[key] = []
      for (const ref of refs) {
        const fields = key === 'arrows' ? ['from','to'] : ['parent']
        const owner = owners.get(String(ref[fields[0]!])) ?? null
        if (fields.some(field => (owners.get(String(ref[field])) ?? null) !== owner)) invalid()
        delete ref.nfprogressStageId
        ref.id = originals.get(String(ref.id)) ?? ref.id!
        for (const field of fields) ref[field] = originals.get(String(ref[field])) ?? ref[field]!
        result.get(owner)![key].push(ref)
      }
    }
    return result
  }

  function changes(value: JsonObject, baseline: JsonObject = data) {
    const prior = split(baseline)
    const changed = [...split(value)].filter(([id, part]) => canonical(part) !== canonical(prior.get(id)))
    return changed.map(([stageId, data]) => {
      if (stages.some(stage => stage.id === stageId && stage.status === 'завершен')) invalid()
      return { stageId, data, baseline: prior.get(stageId) }
    })
  }
  return { data, emptyCompleted, changes }
}
