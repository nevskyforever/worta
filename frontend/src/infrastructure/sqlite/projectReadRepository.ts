import { compareProjects } from '@/core/projects/catalog'
import { observeFailure } from '@/diagnostics/reports'
import type { ProjectReadRepository } from '@/core/repositories/projects'
import type { Project, ProjectListQuery } from '@/types/api'
import { mapProjects, type SqliteProjectReadModel } from './projectMapper'

interface SqliteBridge {
  readProjects(): Promise<SqliteProjectReadModel>
  projectsOwner(): Promise<'pickle' | 'sqlite'>
}

async function bridge(): Promise<SqliteBridge> {
  const { invoke } = await import('@tauri-apps/api/core')
  return {
    readProjects: () => observeFailure('desktop_project_read', 'projects', 'load', invoke<SqliteProjectReadModel>('read_sqlite_projects')),
    projectsOwner: () => invoke<'pickle' | 'sqlite'>('projects_storage_owner'),
  }
}

export class SQLiteProjectReadRepository implements ProjectReadRepository {
  async listProjects(query: ProjectListQuery = {}): Promise<Project[]> {
    const projects = mapProjects(await (await bridge()).readProjects())
    const search = query.search?.trim().toLocaleLowerCase()
    return projects
      .filter((project) => !query.status || project.status === query.status)
      .filter((project) => !search || project.name.toLocaleLowerCase().includes(search)
        || project.stages.some((stage) => stage.name.toLocaleLowerCase().includes(search)))
      .sort((left, right) => compareProjects(query.sort, left, right))
  }

  async getProject(id: string): Promise<Project | null> {
    const project = mapProjects(await (await bridge()).readProjects()).find((item) => item.id === id)
    return project ?? null
  }

  async owner(): Promise<'pickle' | 'sqlite'> {
    return (await bridge()).projectsOwner()
  }
}
