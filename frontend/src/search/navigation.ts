import { inject, provide, shallowRef, watch, type InjectionKey, type ShallowRef } from 'vue'
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router'
import type { SearchTarget } from './types'

type OpenResult = (target: SearchTarget) => Promise<boolean>
type ResourceFocus = Pick<SearchTarget, 'kind' | 'projectId' | 'stageId' | 'noteId' | 'nodeId' | 'matchedText' | 'matchedOffset'>
type SearchResource = {
  focus: ShallowRef<ResourceFocus | null>
  beforeOpen?: () => Promise<boolean>
}

export const webSearchNavigationKey: InjectionKey<OpenResult> = Symbol('webSearchNavigation')
export const searchResourceKey: InjectionKey<SearchResource> = Symbol('searchResource')

function desktopRoute({ kind, projectId, stageId, title }: SearchTarget): RouteLocationRaw {
  const params = stageId ? { projectId, stageId } : { projectId }
  switch (kind) {
    case 'project': return { name: 'project-detail', params: { projectId } }
    case 'stage': return { name: 'stage-detail', params }
    case 'document':
      return { name: stageId ? 'stage-document' : 'document', params, query: { title } }
    case 'note':
    case 'map':
      return {
        name: kind === 'note' ? 'global-project-notes' : 'global-project-map',
        params: { projectId },
        query: stageId ? { stageId } : {},
      }
  }
}

export function useSearchNavigation(): OpenResult {
  const router = useRouter()
  const route = useRoute()
  const openWeb = inject(webSearchNavigationKey, null)
  // Keep the one-shot selection out of URLs and the remembered section paths.
  const focus = shallowRef<ResourceFocus | null>(null)
  const resource: SearchResource = { focus }
  provide(searchResourceKey, resource)
  watch(() => router.currentRoute?.value, () => { focus.value = null }, { flush: 'sync' })

  return async target => {
    const { kind, projectId, stageId, noteId, nodeId, matchedText, matchedOffset } = target
    if (openWeb) {
      if (!await openWeb(target)) return false
    } else {
      if (resource.beforeOpen && !await resource.beforeOpen()) return false
      const destination = desktopRoute(target)
      const path = router.resolve(destination).fullPath
      if (route.fullPath !== path && await router.push(destination)) return false
      if (route.fullPath !== path) return false
    }
    focus.value = kind === 'note' || kind === 'map' || (kind === 'document' && matchedText)
      ? { kind, projectId, stageId, noteId, nodeId, matchedText, matchedOffset } : null
    return true
  }
}
