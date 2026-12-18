import { exchange } from '../src/cloud/noteSyncHeadlessCryptoBridge.testFixture'

const [, , requestPath, responsePath] = process.argv
if (!requestPath || !responsePath) throw new Error('Missing test crypto bridge paths')
await exchange(requestPath, responsePath)
