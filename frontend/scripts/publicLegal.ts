import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'
import { publicLegalPath } from '../src/components/agreement/publicLegalUrl.ts'

const output = publicLegalPath.slice(1)
const documents = new URL('../../backend/app/cloud/documents/', import.meta.url)
const anchors = {
  privacy_policy: 'privacy', user_agreement: 'agreement',
  beta_terms: 'beta', personal_data_consent: 'consent',
}

interface DocumentSource {
  type: keyof typeof anchors
  title: string
  revision: string
  file: string
}

function loadDocument(item: DocumentSource) {
  if (!Object.hasOwn(anchors, item.type) || !/^[a-z]+(\.[a-z]+)?$/.test(item.file)) {
    throw new Error('Unsupported legal document')
  }
  const file = new URL(item.file + '.ru.txt', documents)
  const content = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim()
  if (!content) throw new Error('Empty legal document')
  return { ...item, content }
}

type Document = ReturnType<typeof loadDocument>

function checksum(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// Preserve the existing Python json.dumps separators and field order. The build
// must reject a stale approval even if only one document in the set has changed.
function digest(items: Document[]): string {
  const rows = items.map(({ type, title, revision, content }) => {
    const required = type !== 'privacy_policy'
    const fields = ['wotra.' + type, type, revision, 'ru', title, required, required, checksum(content)]
    return '[' + fields.map(field => JSON.stringify(field)).join(', ') + ']'
  })
  return checksum('[' + rows.join(', ') + ']')
}

function selectedDocuments(approval?: string) {
  const releases: Record<string, DocumentSource[]> = JSON.parse(readFileSync(new URL('releases.json', documents), 'utf8'))
  if (approval === undefined) return { name: 'warning', items: releases.warning.map(loadDocument) }
  for (const name of ['closed', 'review', 'stable', 'registration', 'choice', 'diagnostics']) {
    const items = releases[name].map(loadDocument)
    if (digest(items) === approval) return { name, items }
  }
  throw new Error('Configured legal release does not match the reviewed documents.')
}

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function article({ type, title, content, revision }: Document): string {
  const body = content.split('\n\n').map(part => {
    const tag = /[.!?]$/.test(part) || part.length > 100 ? 'p' : 'h3'
    return '<' + tag + '>' + escapeText(part) + '</' + tag + '>'
  }).join('\n')
  const label = 'Редакция ' + escapeText(revision)
  const date = /^\d{4}-\d{2}-\d{2}\./.test(revision)
    ? '<time datetime="' + revision.slice(0, 10) + '">' + label + '</time>'
    : '<small>' + label + '</small>'
  return `<article id="${anchors[type]}">
    <h2 id="wotra.${type}">${escapeText(title)}</h2>
    ${date}
    <div>${body}</div>
    <footer><a href="#top">К содержанию</a><a href="mailto:contact@worta.ru">contact@worta.ru</a></footer>
  </article>`
}

// Public, readable before sign-in, even without cookies, JavaScript or the API.
export function publicLegalHtml(approval?: string): string {
  const { name, items } = selectedDocuments(approval)
  const links = items.map(({ type, title }) => `<a href="#${anchors[type]}">${escapeText(title)}</a>`)
  let owner = ''
  if (name === 'stable' || name === 'registration' || name === 'choice' || name === 'diagnostics') {
    links.push('<a href="#owner">Связь с оператором</a>')
    owner = '<address id="owner"><strong>Связь с оператором</strong><br><a href="mailto:contact@worta.ru">contact@worta.ru</a></address>'
  }
  if (approval === undefined) {
    links.push('<a href="/api/v1/legal/documents/public">Проверить действующие документы на сервере</a>')
  }
  const template = readFileSync(new URL('./publicLegal.html', import.meta.url), 'utf8')
  return template.replace('<!-- documents -->', () =>
    `<nav aria-label="Содержание">${links.join('\n')}</nav>\n${owner}\n${items.map(article).join('\n')}`)
}

export function publicLegalPage(command: 'build' | 'serve', env: NodeJS.ProcessEnv): Plugin | false {
  if (command === 'build' && (env.VITE_WORTA_ERROR_REPORTS === '1')
    !== (selectedDocuments(env.WORTA_LEGAL_SET_SHA256).name === 'choice')) {
    throw new Error('Error reports require matching approval and the explicit build flag.')
  }
  // Desktop opens the public site in a browser.
  if (env.TAURI_ENV_PLATFORM || env.VITE_DESKTOP_CLOUD !== undefined || env.WORTA_DESKTOP_STAGING === '1') {
    return false
  }
  const approval = env.WORTA_LEGAL_SET_SHA256
  const page = command === 'build' ? publicLegalHtml(approval) : undefined
  return {
    name: 'worta-public-legal',
    generateBundle() {
      if (page) this.emitFile({ type: 'asset', fileName: output, source: page })
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0]
        if (path !== '/' + output && path !== '/legal/' && path !== '/legal') return next()
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.end(publicLegalHtml(approval))
      })
    },
  }
}
