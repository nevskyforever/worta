import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const privateNames = new Set([
  '.git', '.ssh', '.npmrc', '.netrc', '.pypirc', 'id_rsa', 'id_ed25519', 'credentials.json',
])
const privateExtension = /\.(?:env|key|pem|p8|p12|pfx|jks|keystore|pkl|dump|sql(?:\.gz)?|(?:db|sqlite3?)(?:-wal|-shm|-journal)?)$/

// Vite copies public assets even when Git ignores them. Never read or log
// private file contents. Reject links instead of traversing outside the tree.
export function checkPublicAssets(directory: string): void {
  const root = lstatSync(directory, { throwIfNoEntry: false })
  if (!root) return
  if (!root.isDirectory()) throw new Error('Public assets require a regular directory')
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = entry.name.toLowerCase()
    if (privateNames.has(name) || name.startsWith('.env.') ||
        privateExtension.test(name) || (!entry.isFile() && !entry.isDirectory())) {
      throw new Error('Private file or link in public assets: ' + entry.name)
    }
    if (entry.isDirectory()) checkPublicAssets(join(directory, entry.name))
  }
}
