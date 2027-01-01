import { expect, it, vi } from 'vitest'
import * as runtime from '@/platform/runtime'
import { contentApi } from '@/api/content'
import type { HelpSection } from '@/types/content'
import { bundledHelp, bundledLanguages } from './bundledContent'
import { nodeLabels } from './mapControls'

function mapArticle(sections: HelpSection[]): string | undefined {
  for (const section of sections) {
    if (section.key === 'mind_maps') return section.content
    const nested = mapArticle(section.children)
    if (nested) return nested
  }
}

it.each(bundledLanguages())('explains the same map commands on Desktop and Web in $code', async ({ code }) => {
  const original = mapArticle(await bundledHelp(code))
  const platform = vi.spyOn(runtime, 'currentPlatform')
  const intro = async () => mapArticle(await contentApi.help(code))?.match(/<\/h2><p>(.*?)<\/p>/)?.[1]
  platform.mockReturnValue('tauri')
  const desktop = await intro()
  platform.mockReturnValue('web')
  const web = await intro()
  expect(desktop).toBeTruthy()
  expect(web).toContain(desktop)
  expect(web).not.toEqual(desktop)
  expect(mapArticle(await bundledHelp(code))).toEqual(original)
  expect(Object.values(nodeLabels[code])).toHaveLength(8)
  if (code === 'ru') {
    expect(desktop).toContain('плавающей панели')
    expect(desktop).not.toContain('телефоне')
    expect(web).toContain('над клавиатурой')
  } else {
    expect(web + Object.values(nodeLabels[code]).join('')).not.toMatch(/[а-яё]/iu)
  }
})
