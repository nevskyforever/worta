import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

const output = 'legal/index.html'

// One text source for the public copy and the authenticated exact-revision prompt.
// The static page is readable without a session, cookies, JavaScript or a running API.
export function publicLegalHtml(): string {
  const template = readFileSync(new URL('./publicLegal.html', import.meta.url), 'utf8')
  return template.replace(/<!-- (privacy|agreement) -->/g, (_, name: string) => {
    const source = new URL('../../backend/app/cloud/documents/' + name + '.ru.txt', import.meta.url)
    const raw = readFileSync(source, 'utf8').trim()
    if (!raw) throw new Error('Empty legal text: ' + name)
    const text = raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    return text.split(/\r?\n\r?\n/).map(part => {
      const tag = /[.!?]$/.test(part) ? 'p' : 'h3'
      return '<' + tag + '>' + part + '</' + tag + '>'
    }).join('\n')
  })
}

export function publicLegalPage(): Plugin {
  return {
    name: 'worta-public-legal',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: output, source: publicLegalHtml() })
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0]
        if (path !== '/' + output && path !== '/legal/') return next()
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.end(publicLegalHtml())
      })
    },
  }
}
