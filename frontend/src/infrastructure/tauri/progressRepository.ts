import { invoke } from '@tauri-apps/api/core'
import { diagnostics } from '@/diagnostics/service'
import { afterProgressWrite, afterProjectWrite } from '@/services/localNoteWrites'

import type {
  ManualProgressInput,
  ProgressRepository,
  RemoveProgressInput,
} from '@/core/repositories/progress'
import type { ProgressResult, Project } from '@/types/api'

export class TauriProgressRepository implements ProgressRepository {
  add(input: ManualProgressInput): Promise<ProgressResult> {
    const command = input.stageId ? 'add_stage_progress' : 'add_project_progress'
    return diagnostics.observe('desktop_progress', input.stageId ? 'stages' : 'projects', 'progress_writer', invoke<ProgressResult>(command, { command: {
      projectId: input.projectId,
      ...(input.stageId ? { stageId: input.stageId } : {}),
      newTotal: input.newTotal,
      ...(input.editedSymbols === undefined ? {} : { editedSymbols: input.editedSymbols }),
      ...(input.expectedHeads===undefined?{}:{expectedHeads:input.expectedHeads}),
    } })).then(afterProgressWrite)
  }

  remove(input: RemoveProgressInput): Promise<Project> {
    return diagnostics.observe('desktop_progress', input.stageId ? 'stages' : 'projects', 'remove', invoke<Project>('delete_progress', {
      command: {
        projectId: input.projectId,
        entryId: input.entryId,
        stageId: input.stageId ?? null,
      },
    })).then(afterProjectWrite(input.projectId))
  }
}
