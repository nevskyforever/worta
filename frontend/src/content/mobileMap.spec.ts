import { expect, it } from 'vitest'
import { contentApi } from '@/api/content'
import type { HelpSection } from '@/types/content'
import { bundledHelp, bundledLanguages } from './bundledContent'
import { nodeLabels } from './mobileMap'

function mapArticle(sections: HelpSection[]): string | undefined {
  for (const section of sections) {
    if (section.key === 'mind_maps') return section.content
    const nested = mapArticle(section.children)
    if (nested) return nested
  }
}

it.each(bundledLanguages())('adds localized touch instructions only to Web help in $code', async ({ code }) => {
  const original = mapArticle(await bundledHelp(code))
  const web = mapArticle(await contentApi.help(code))
  const paragraph = web?.match(/<\/h2><p>(.*?)<\/p>/)?.[1]
  expect(paragraph).toBeTruthy()
  expect(web).not.toEqual(original)
  expect(mapArticle(await bundledHelp(code))).toEqual(original)
  expect(Object.values(nodeLabels[code])).toHaveLength(8)
  if (code !== 'ru') expect(paragraph + Object.values(nodeLabels[code]).join('')).not.toMatch(/[а-яё]/iu)
})
