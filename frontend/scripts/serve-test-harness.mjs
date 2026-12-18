// Share only the immutable frontend. Each scenario starts its own browser and API.
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'vite'

const readyFile = process.argv[2]
const server = await createServer({
  // Other browser suites may rebuild Vite's normal dependency cache concurrently.
  cacheDir: readyFile + '-cache',
  optimizeDeps: { entries: ['scripts/browser-cloud-account-harness.html'] },
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, watch: null },
})
try {
  await server.listen()
  const address = server.httpServer.address()
  if (!address || typeof address === 'string') throw Error('Expected a TCP listener')
  await writeFile(readyFile, String(address.port), { flag: 'wx' })
  // Closing the parent pipe also stops the server on interrupted pytest runs.
  await once(process.stdin.resume(), 'end')
} finally {
  await server.close()
}
