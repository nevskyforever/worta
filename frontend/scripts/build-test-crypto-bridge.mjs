// Emit a single test module on stdout. Node resolves external dependencies
// from frontend/ when pytest pipes this module to a fresh process per request.
import { resolve } from 'node:path'
import { build } from 'vite'

const result = await build({
  configFile: false,
  envFile: false,
  logLevel: 'silent',
  resolve: { alias: { '@': resolve('src') } },
  build: {
    ssr: 'scripts/run-test-crypto-bridge.mjs',
    write: false,
    copyPublicDir: false,
  },
})
if (result.output.length !== 1 || result.output[0].type !== 'chunk') {
  throw new Error('Expected one self-contained crypto bridge module')
}
process.stdout.write(result.output[0].code)
