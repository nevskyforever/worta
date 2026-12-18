import { canonicalizeSyncTimestamp } from '@/cloud/syncTimestamp'
import { BrowserCloudReadError, type BrowserCloudProjectRead } from './cloudRead'
import type { CloudProjectPlan } from './cloudProjectMetadataCreate'
import type { MaterialEdit } from './materialAuthor'
import { replaySame } from './replayRecords'
import type { StageEdit } from './stageAuthor'
import type { WebCatalog } from './webCatalog'
import type { WebMaterials } from './webMaterials'

// Called only with verified, decrypted snapshots before sealing. A draft can
// replace an older value only in the same live entity. If the cloud already
// holds a newer competing edit, leave the unsaved draft in the open editor.
export class DraftNotSent extends BrowserCloudReadError {
  constructor() { super('server_changed') }
}
function stale(): never { throw new DraftNotSent() }

function mergeField<T>(before: T, draft: T, current: T, editedAt: string, remoteAt: string): T {
  if (replaySame(before, draft)) return current
  if (replaySame(before, current) || replaySame(draft, current)) return draft
  if (canonicalizeSyncTimestamp(editedAt) <= canonicalizeSyncTimestamp(remoteAt)) stale()
  return draft
}

function sameOwner(before: BrowserCloudProjectRead, current: BrowserCloudProjectRead) {
  const a = before.planHead, b = current.planHead
  if (!a || !b || !current.materials || before.nativeBootstrap || current.nativeBootstrap
    || before.projectId !== current.projectId || before.cursor >= current.cursor || a.epoch !== b.epoch
    || a.header.account_id !== b.header.account_id || a.header.bootstrap_id !== b.header.bootstrap_id
    || !replaySame(before.progressHeads ?? [], current.progressHeads ?? [])) stale()
  return b.header
}

export function rebaseProject(before: BrowserCloudProjectRead, current: BrowserCloudProjectRead,
  name: string, plan: CloudProjectPlan, editedAt: string) {
  const head = sameOwner(before, current)
  const prior = before.metadata, remote = current.metadata
  if (prior.status !== remote.status || prior.unit !== remote.unit || prior.stages_enabled !== remote.stages_enabled
    || !replaySame(prior.cover_reference ?? null, remote.cover_reference ?? null)
    || !replaySame(before.structure ?? null, current.structure ?? null)) stale()
  if (before.planHead!.header.event_id === head.event_id) return { name, plan }
  if (head.revision <= before.planHead!.header.revision || plan.unit !== prior.unit
    || (plan.stages_enabled !== undefined && plan.stages_enabled !== prior.stages_enabled)) stale()
  // The dialog already omits untouched optional settings. Preserve the same
  // distinction for required fields which were filled from the old snapshot.
  const merge = <T>(a: T, b: T, c: T) => mergeField(a, b, c, editedAt, head.updated_at)
  return {
    name: merge(prior.name, name, remote.name),
    plan: {
      ...plan,
      goal: merge(prior.goal, plan.goal, remote.goal),
      deadline: merge(prior.deadline, plan.deadline, remote.deadline),
      personal_goal: merge(prior.personal_goal, plan.personal_goal, remote.personal_goal),
      ...(plan.work_method === undefined ? {} : { work_method: merge(prior.work_method, plan.work_method, remote.work_method) as CloudProjectPlan['work_method'] }),
      ...(plan.auto_freeze === undefined ? {} : { auto_freeze: merge(prior.auto_freeze, plan.auto_freeze, remote.auto_freeze) }),
      ...(plan.streak_enabled === undefined ? {} : { streak_enabled: merge(prior.streak_enabled, plan.streak_enabled, remote.streak_enabled) }),
      ...(plan.combine_stage_mindmaps === undefined ? {} : { combine_stage_mindmaps: merge(prior.combine_stage_mindmaps, plan.combine_stage_mindmaps, remote.combine_stage_mindmaps) }),
    },
  }
}

export function rebaseStage(before: BrowserCloudProjectRead, current: BrowserCloudProjectRead, edit: StageEdit): StageEdit {
  sameOwner(before, current)
  const others = (read: BrowserCloudProjectRead) => read.structure?.stages.filter(row => row.header.entity_id !== edit.stageId) ?? []
  if (edit.complete || edit.cursor !== before.cursor || edit.projectId !== before.projectId
    || !replaySame(before.planHead, current.planHead) || !replaySame(others(before), others(current))
    || !replaySame(before.structure?.order ?? null, current.structure?.order ?? null)) stale()
  const prior = before.structure?.stages.find(row => row.header.entity_id === edit.stageId)
  const remote = current.structure?.stages.find(row => row.header.entity_id === edit.stageId)
  if (edit.create && !prior && !remote) return { ...edit, cursor: current.cursor }
  const a = prior?.stage, b = remote?.stage
  if (edit.create || !a || !b || a.status !== b.status || a.unit !== b.unit || a.created_at !== b.created_at
    || remote.header.event_id === edit.eventId || (remote.header.event_id !== prior.header.event_id
      && remote.header.revision <= prior.header.revision)) stale()
  const merge = <T>(old: T, local: T, fresh: T) => mergeField(old, local, fresh, edit.updatedAt, remote.header.updated_at)
  return {
    ...edit, cursor: current.cursor, name: merge(a.name, edit.name, b.name),
    goal: merge(a.goal, edit.goal, b.goal), deadline: merge(a.deadline, edit.deadline, b.deadline),
    personalGoal: merge(a.personal_goal, edit.personalGoal, b.personal_goal),
    options: edit.options && {
      work_method: merge(a.work_method, edit.options.work_method, b.work_method),
      auto_freeze: merge(a.auto_freeze, edit.options.auto_freeze, b.auto_freeze),
      streak_enabled: merge(a.streak_enabled, edit.options.streak_enabled, b.streak_enabled),
    },
  }
}

export function canRenameFolder(before: WebCatalog, current: WebCatalog, id: string, editedAt: string) {
  const a = before.heads.get('folder:' + id), b = current.heads.get('folder:' + id)
  return !!a?.payload && !!b?.payload && !a.deleted_at && !b.deleted_at && a.header.account_id === b.header.account_id
    && b.header.revision > a.header.revision && canonicalizeSyncTimestamp(editedAt) > canonicalizeSyncTimestamp(b.header.updated_at)
}

// Keep all incoming edits pinned to the same authenticated account cursor.
// Changing a parent is allowed only for a newer draft of the same live owner.
// The server retains the prior encrypted event; no delete is replayed here.
export function rebaseMaterial(before: WebMaterials, current: WebMaterials, edit: MaterialEdit) {
  const match = (row: WebMaterials['heads'][number]) => row.entity_type === edit.kind && row.project_id === edit.projectId
  const head = (view: WebMaterials) => {
    if (edit.kind === 'map') {
      const map = view.maps.find(row => row.stage_id === edit.stageId)
      return map && view.heads.find(row => match(row) && row.event_id === map.event_id)
    }
    const id = edit.kind === 'note' ? edit.noteId : view.documents.find(row => row.stage_id === edit.stageId)?.id
    return view.heads.find(row => match(row) && row.entity_id === id)
  }
  const old = head(before), fresh = head(current)
  if (!old || !fresh || !edit.editedAt || old.entity_id !== fresh.entity_id || old.deleted_at || fresh.deleted_at
    || old.revision >= fresh.revision || old.server_sequence >= fresh.server_sequence || edit.eventId === fresh.event_id) stale()
  if (edit.kind === 'note') {
    const a = before.notes.find(row => row.id === edit.noteId), b = current.notes.find(row => row.id === edit.noteId)
    if (!a || !b || edit.create || edit.remove || a.source_type !== 'project' || b.source_type !== 'project'
      || a.stage_id !== edit.stageId || b.stage_id !== edit.stageId || a.content_format !== b.content_format) stale()
    const merge = <T>(previous: T, local: T, remote: T) => mergeField(previous, local, remote, edit.editedAt!, fresh.updated_at)
    edit.title = merge(a.title, edit.title, b.title)
    edit.content = merge(a.content, edit.content, b.content)
    edit.checklist = merge(a.checklist, edit.checklist, b.checklist)
    edit.tags = merge(a.tags, edit.tags, b.tags)
    edit.pinned = merge(a.pinned, edit.pinned, b.pinned)
    if (edit.color !== undefined) edit.color = merge(a.color, edit.color, b.color)
    if (edit.archived !== undefined) edit.archived = merge(a.archived, edit.archived, b.archived)
    if (edit.sortOrder !== undefined) edit.sortOrder = merge(a.sort_order, edit.sortOrder, b.sort_order)
  } else {
    if (canonicalizeSyncTimestamp(edit.editedAt) <= canonicalizeSyncTimestamp(fresh.updated_at)) stale()
    if (edit.kind === 'document') {
      const a = before.documents.find(doc => doc.id === old.entity_id), b = current.documents.find(doc => doc.id === fresh.entity_id)
      if (!a || !b || a.title !== edit.title || b.title !== edit.title || a.created_at !== b.created_at) stale()
    } else {
      const a = before.maps.find(row => row.event_id === old.event_id)
      const b = current.maps.find(row => row.event_id === fresh.event_id)
      if (!a || !b) stale()
      // Editing a card title must not roll back an independent layout change.
      if (replaySame(a.data, edit.data)) edit.data = b.data
      if (edit.annotations) {
        for (const key of Object.keys(edit.annotations)) {
          if (Object.hasOwn(a.annotations, key) && Object.hasOwn(b.annotations, key)
            && replaySame(edit.annotations[key], a.annotations[key])) edit.annotations[key] = b.annotations[key]
        }
      }
    }
  }
}
