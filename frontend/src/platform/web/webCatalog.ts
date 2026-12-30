import type { AccountDescriptor, AccountPushItem } from '@/api/encryptedSyncV3'
import { CATALOG_LIMITS, sealCatalogEvent, validateCatalogEvent, type CatalogDependencies, type CatalogEvent, type CatalogPayload, type CatalogType } from '@/cloud/accountCatalogCodec'
import { canonical, type ProjectMetadataEvent } from '@/cloud/projectMetadataCodec'
import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import type { AccountMasterKey } from '@/crypto'

export type CatalogEdit =
  | { kind: 'folder'; id: string; name: string | null }
  | { kind: 'folder_membership'; id: string; folder: string | null }
  | { kind: 'project_order'; ids: string[]; move?: {id:string; folder:string | null} }
  | { kind: 'folder_order'; ids: string[] }

export interface WebCatalog {
  heads: Map<string, CatalogEvent>
  projects: CatalogDependencies['projects']
}
const key = (kind: CatalogType, id: string) => kind + ':' + id
function invalid(): never { throw new Error('catalog_snapshot_changed') }

export function readCatalog(rows: {event: CatalogEvent; descriptor: AccountDescriptor}[], histories: Map<string, ProjectMetadataEvent[]>): WebCatalog {
  const projects = Object.fromEntries([...histories].map(([id, events]) => {
    const h = events.at(-1)!.header
    return [id, { bootstrap_id: h.bootstrap_id, metadata_event_id: h.event_id }]
  }))
  const seen = new Map<string, CatalogEvent>()
  const tips = new Map<string, Map<string, CatalogEvent>>()
  const account = rows[0]?.descriptor.canonical_user_id
  for (const {event, descriptor: d} of rows) {
    validateCatalogEvent(event)
    const h = event.header, owner = key(h.entity_type, h.entity_id)
    if (seen.has(h.event_id) || h.account_id !== account || h.scope !== d.scope
      || h.account_id !== d.canonical_user_id || h.entity_id !== d.entity_id || h.entity_type !== d.entity_type
      || h.device_id !== d.device_id || h.event_id !== d.event_id || h.revision !== d.revision
      || h.updated_at !== canonicalizeSyncTimestamp(d.updated_at)
      || event.deleted_at !== (d.deleted_at ? canonicalizeSyncTimestamp(d.deleted_at) : null)
      || d.operation !== (event.deleted_at ? 'delete' : 'upsert')) invalid()
    // Concurrent edits can refer to the same parent. A later Desktop resolution
    // joins those branches, with counters based on the parents it actually names.
    let revision = 0, generation = 0
    for (const ref of h.parent_event_ids) {
      const parent = seen.get(ref)?.header
      if (!parent || parent.entity_type !== h.entity_type || parent.entity_id !== h.entity_id) invalid()
      revision = Math.max(revision, parent.revision)
      generation = Math.max(generation, parent.generation)
    }
    if (h.revision !== revision + 1 || h.generation !== generation + 1) invalid()
    for (const [id, dep] of Object.entries(event.dependencies.projects)) {
      if (!histories.get(id)?.some(m => m.header.account_id === account && m.header.project_id === id
        && m.header.event_id === dep.metadata_event_id && m.header.bootstrap_id === dep.bootstrap_id)) invalid()
    }
    for (const [type, deps] of [['folder', event.dependencies.folders], ['folder_membership', event.dependencies.memberships]] as const) {
      for (const [id, refs] of Object.entries(deps)) for (const ref of refs) {
        const source = seen.get(ref)
        if (!source || source.header.entity_type !== type || source.header.entity_id !== id || type === 'folder' && source.deleted_at) invalid()
      }
    }
    seen.set(h.event_id, event)
    const active = tips.get(owner) ?? new Map<string, CatalogEvent>()
    for (const ref of h.parent_event_ids) active.delete(ref)
    active.set(h.event_id, event)
    if (active.size > CATALOG_LIMITS.parents) invalid()
    tips.set(owner, active)
  }
  const heads = new Map<string, CatalogEvent>()
  for (const [owner, active] of tips) {
    if (active.size !== 1) invalid()
    heads.set(owner, active.values().next().value!)
  }
  return { heads, projects }
}

export function catalogView({heads, projects}: WebCatalog) {
  function order(type: 'project_order' | 'folder_order', ids: string[]) {
    const payload = heads.get(key(type,type))?.payload
    const ordered = new Set(payload && 'ids' in payload ? payload.ids.filter(id => ids.includes(id)) : [])
    return [...new Set([...ordered, ...ids])]
  }
  const names = new Map<string, string>()
  const membership = new Map<string, string>()
  for (const {header, payload} of heads.values()) {
    if (payload && 'name' in payload) names.set(header.entity_id, payload.name)
    if (payload && 'folder_id' in payload && payload.folder_id) membership.set(header.entity_id, payload.folder_id)
  }
  for (const [id, folder] of membership) if (!names.has(folder)) membership.delete(id)
  return { folders: order('folder_order', [...names.keys()]).map(id => ({id, name: names.get(id)!})),
    membership, order: order('project_order', Object.keys(projects)) }
}

export async function sealCatalogEdit(amk: AccountMasterKey, account: string, device: string, catalog: WebCatalog, edit: CatalogEdit) {
  const heads = new Map(catalog.heads)
  const pending: CatalogEvent[] = []
  const view = catalogView(catalog)
  function add(type: CatalogType, id: string, payload: CatalogPayload, dependencies: CatalogDependencies) {
    const prior = heads.get(key(type,id))?.header
    const deleted = !payload || 'folder_id' in payload && !payload.folder_id
    const updated_at = canonicalizeSyncTimestamp(new Date().toISOString())
    const event: CatalogEvent = { version: 1, dependencies, payload, deleted_at: deleted ? updated_at : null,
      header: { scope: 'account', account_id: account, device_id: device, entity_id: id, entity_type: type,
        parent_event_ids: prior ? [prior.event_id] : [], event_id: crypto.randomUUID(), updated_at,
        generation: (prior?.generation ?? 0) + 1, revision: (prior?.revision ?? 0) + 1,
        operation: !prior ? 'create' : deleted ? 'delete' : 'update' } }
    heads.set(key(type,id), event)
    pending.push(event)
  }
  const deps = (): CatalogDependencies => ({projects:{}, folders:{}, memberships:{}})
  function move(id: string, folder: string | null) {
    const d = deps()
    if (!Object.hasOwn(catalog.projects, id)) invalid()
    d.projects = Object.fromEntries([[id, catalog.projects[id]!]])
    if (folder) {
      if (!view.folders.some(f => f.id === folder)) invalid()
      d.folders = { [folder]: [heads.get(key('folder',folder))!.header.event_id] }
    }
    add('folder_membership', id, {folder_id: folder}, d)
  }
  if (edit.kind === 'folder') {
    const existing = view.folders.some(f => f.id === edit.id)
    if (!existing && (heads.has(key('folder', edit.id)) || !edit.name)) invalid()
    if (edit.name && view.folders.some(f => f.id !== edit.id && f.name === edit.name?.trim())) invalid()
    if (edit.name === null) for (const [id, owner] of view.membership) if (owner === edit.id) move(id, null)
    add('folder', edit.id, edit.name === null ? null : {name:edit.name.trim()}, deps())
  } else if (edit.kind === 'folder_membership') move(edit.id, edit.folder)
  else {
    if (edit.kind === 'project_order' && edit.move) move(edit.move.id, edit.move.folder)
    const ids = edit.kind === 'project_order' ? view.order : view.folders.map(f => f.id)
    if (canonical([...ids].sort()) !== canonical([...edit.ids].sort())) invalid()
  }
  // Desktop recognises the catalog once both order streams have a head.
  const next = catalogView({heads, projects:catalog.projects})
  if (!heads.has(key('folder_order','folder_order')) || edit.kind === 'folder_order'
    || (edit.kind === 'folder' && (edit.name === null || !view.folders.some(f => f.id === edit.id)))) {
    const ids = edit.kind === 'folder_order' ? edit.ids : next.folders.map(f => f.id)
    const folders = Object.fromEntries(ids.map(id => [id, [heads.get(key('folder',id))!.header.event_id]]))
    add('folder_order','folder_order',{ids},{...deps(), folders})
  }
  const lastOrder = heads.get(key('project_order','project_order'))?.payload
  if (edit.kind === 'project_order' || !lastOrder || !('ids' in lastOrder) ||
      canonical([...lastOrder.ids].sort()) !== canonical([...next.order].sort())) {
    const ids = edit.kind === 'project_order' ? edit.ids : next.order
    const memberships = Object.fromEntries(ids.map(id => {
      if (!heads.has(key('folder_membership',id))) move(id,null)
      return [id, [heads.get(key('folder_membership',id))!.header.event_id]]
    }))
    add('project_order','project_order',{ids},{...deps(), projects:catalog.projects, memberships})
  }
  if (pending.length > 100) invalid()
  const items: AccountPushItem[] = []
  try {
    for (const event of pending) {
      const {entity_id, entity_type, event_id, updated_at, revision} = event.header
      items.push({object:await sealCatalogEvent(amk,event), event:{scope:'account', canonical_user_id: account,
        entity_id, entity_type, event_id, revision, updated_at, operation:event.deleted_at ? 'delete':'upsert', deleted_at:event.deleted_at}})
    }
    return {items, pending}
  } catch (error) {
    for (const {object} of items) { object.nonce.fill(0); object.ciphertext.fill(0) }
    throw error
  }
}

// Both snapshots have already passed account, epoch, project and lineage checks.
// Rebuild only edits whose visible operands still refer to the same revisions.
export function catalogEditUnchanged(before: WebCatalog, after: WebCatalog, edit: CatalogEdit): boolean {
  const unchanged = (kind: CatalogType, id: string) =>
    before.heads.get(key(kind,id))?.header.event_id === after.heads.get(key(kind,id))?.header.event_id
  function sameMove({id, folder}: {id:string; folder:string | null}) {
    const source = catalogView(before).membership.get(id)
    return unchanged('folder_membership', id) && (!source || unchanged('folder', source))
      && (!folder || unchanged('folder', folder))
  }
  switch (edit.kind) {
    case 'folder':
      // Deletion also dissolves the folder and removes every membership.
      return edit.name !== null && unchanged('folder', edit.id)
    case 'folder_membership':
      return sameMove(edit)
    case 'project_order':
      // Membership changes can change which cards a filtered drag reorders.
      return unchanged('project_order','project_order')
        && edit.ids.every(id => unchanged('folder_membership',id))
        && (!edit.move || sameMove(edit.move))
    case 'folder_order':
      return unchanged('folder_order','folder_order') && edit.ids.every(id => unchanged('folder',id))
  }
}
