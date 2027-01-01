import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import type { Plugin, ServerOptions } from 'vite'
import { defineConfig } from 'vitest/config'
import { enableE2eLegalGateSkip } from './scripts/e2eLegalGate.ts'
import { checkPublicAssets } from './scripts/publicAssets.ts'
import { publicLegalPage } from './scripts/publicLegal.ts'

function syncMindMapAssets(): Plugin {
  const source = fileURLToPath(new URL('../mindmap_assets/', import.meta.url))
  const target = fileURLToPath(new URL('./public/mindmap-assets/', import.meta.url))
  const webAssets = [
    'index.html',
    'app.js',
    'viewport.js',
    'i18n.js',
    'MindElixir.js',
    'MindElixir.css',
    'LICENSE.txt',
    'NOTICE.txt',
  ].map(name => ({ name, data: readFileSync(resolve(source, name)) }))

  // The iframe loads its own relative scripts, styles and ES modules. A query
  // on index.html alone would still let the browser reuse an older bridge.
  const hash = createHash('sha256')
  for (const { name, data } of webAssets) hash.update(name).update(':' + data.length + ':').update(data)
  const version = hash.digest('hex').slice(0, 20)
  const directory = resolve(target, version)

  return {
    name: 'nfprogress-mindmap-assets',
    config: () => ({ define: { __WORTA_MINDMAP_VERSION__: JSON.stringify(version) } }),
    configResolved(config) {
      if (config.command === 'build' && config.publicDir) checkPublicAssets(config.publicDir)
      rmSync(target, { recursive: true, force: true })
      mkdirSync(directory, { recursive: true })
      for (const { name, data } of webAssets) {
        writeFileSync(resolve(directory, name), data)
      }
    },
  }
}

const stagingProxy: ServerOptions['proxy'] = {
  '^/api/v[123]/': { target: 'https://app.worta.ru', changeOrigin: true },
}

export default defineConfig(({ command, mode }) => ({
  define: {
    // Use the very same environment that passed publicLegalPage's release check.
    ...(command === 'build' && {
      'import.meta.env.VITE_WORTA_ERROR_REPORTS': JSON.stringify(process.env.VITE_WORTA_ERROR_REPORTS === '1' ? '1' : '0'),
    }),
    __WORTA_E2E_SKIP_LEGAL_GATE__: JSON.stringify(enableE2eLegalGateSkip(command, mode, process.env)),
  },
  plugins: [syncMindMapAssets(), publicLegalPage(command, process.env), vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    ...(process.env.WORTA_DESKTOP_STAGING === '1' ? { hmr: false, watch: null } : {}),
    proxy: process.env.WORTA_DESKTOP_STAGING === '1' ? stagingProxy : {
      '/api': 'http://127.0.0.1:8000',
      '/health': 'http://127.0.0.1:8000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: true,
    restoreMocks: true,
  },
}))
