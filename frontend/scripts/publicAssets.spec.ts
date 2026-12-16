// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { checkPublicAssets } from './publicAssets'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'worta-public-'))
  const assets = join(root, 'public')
  mkdirSync(join(assets, 'icons'), { recursive: true })
  return { root, assets }
}

let profile: ReturnType<typeof fixture>
beforeEach(() => { profile = fixture() })
afterEach(() => rmSync(profile.root, { recursive: true, force: true }))

it.each(['.env', '.env.local', 'app.env', 'updater.KEY', 'profile.sqlite3-wal', 'notes.db', 'backup.pkl', 'backup.SQL', '.npmrc'])(
  'refuses a private file in a nested asset directory (%s)', name => {
    writeFileSync(join(profile.assets, 'icons', name), 'synthetic')
    expect(() => checkPublicAssets(profile.assets)).toThrow('Private file or link')
  },
)

it('allows normal assets and refuses repository metadata', () => {
  writeFileSync(join(profile.assets, 'icons', 'book.webp'), '')
  writeFileSync(join(profile.assets, 'manifest.webmanifest'), '{}')
  expect(() => checkPublicAssets(profile.assets)).not.toThrow()
  mkdirSync(join(profile.assets, '.git'))
  expect(() => checkPublicAssets(profile.assets)).toThrow('Private file or link')
})

it('refuses directory links even when the target contains only public files', () => {
  symlinkSync(join(profile.assets, 'icons'), join(profile.assets, 'alias'), 'junction')
  expect(() => checkPublicAssets(profile.assets)).toThrow('Private file or link')
})
