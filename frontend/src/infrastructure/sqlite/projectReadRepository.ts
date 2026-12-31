import { compareProjects } from '@/core/projects/catalog'
import { diagnostics } from '@/diagnostics/service'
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
    readProjects: () => invoke<SqliteProjectReadModel>('read_sqlite_projects'),
    projectsOwner: () => invoke<'pickle' | 'sqlite'>('projects_storage_owner'),
  }
}

function readProjects(): Promise<Project[]> {
  return diagnostics.observe('desktop_project_read', 'projects', 'load',
    bridge().then(source => source.readProjects()).then(mapProjects))
}

export class SQLiteProjectReadRepository implements ProjectReadRepository {
  async listProjects(query: ProjectListQuery = {}): Promise<Project[]> {
    const projects = await readProjects()
    const search = query.search?.trim().toLocaleLowerCase()
    return projects
      .filter((project) => !query.status || project.status === query.status)
      .filter((project) => !search || project.name.toLocaleLowerCase().includes(search)
        || project.stages.some((stage) => stage.name.toLocaleLowerCase().includes(search)))
      .sort((left, right) => compareProjects(query.sort, left, right))
  }

  async getProject(id: string): Promise<Project | null> {
    const project = (await readProjects()).find((item) => item.id === id)
    return project ?? null
  }

  async owner(): Promise<'pickle' | 'sqlite'> {
    return (await bridge()).projectsOwner()
  }
}
