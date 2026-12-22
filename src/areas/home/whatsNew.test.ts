import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import {
  DISCORD_URL,
  DOCS_URL,
  RELEASE_NOTES,
  WHATS_NEW_STORAGE_KEY,
  claimWhatsNewHighlight,
  compareVersions,
  createWhatsNewSession,
  dismissWhatsNewHighlight,
  githubReleaseUrl,
  isNewerVersion,
  normalizeVersion,
  readSeenVersion,
  resolveReleaseNotes,
  type StorageLike,
} from './whatsNew'

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial }
  return {
    data,
    getItem: (key) => (Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null),
    setItem: (key, value) => { data[key] = value },
  }
}

test('bundled release notes cover the installed package.json version and valid links', () => {
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf-8')) as { version: string }
  const notes = resolveReleaseNotes(pkg.version)

  assert.equal(notes.hasBundledNotes, true, `releaseNotes.json should contain an entry for ${pkg.version}`)
  assert.equal(notes.version, pkg.version)
  assert.ok(notes.title.length > 0)
  assert.ok(notes.summary.length > 0)
  assert.ok(notes.highlights.length > 0)
  assert.equal(notes.releaseUrl, `https://github.com/lightningpixel/modly/releases/tag/v${pkg.version}`)

  assert.equal(DOCS_URL, 'https://modly3d.app')
  assert.equal(DISCORD_URL, 'https://discord.gg/BvjDCvS3yr')
  assert.ok(RELEASE_NOTES.length >= 3)
})

test('normalizeVersion and compareVersions handle semver, v prefixes, and prereleases', () => {
  assert.equal(normalizeVersion(' v0.5.2 '), '0.5.2')
  assert.equal(normalizeVersion('V1.2.3'), '1.2.3')
  assert.equal(normalizeVersion(null), '')

  assert.ok(compareVersions('0.5.2', '0.5.1') > 0)
  assert.ok(compareVersions('0.10.0', '0.5.2') > 0)
  assert.equal(compareVersions('v0.5.2', '0.5.2'), 0)
  assert.ok(compareVersions('0.5.1', '0.5.2') < 0)
  assert.ok(compareVersions('0.5.2', '0.5.2-rc.1') > 0)
  assert.ok(compareVersions('0.5.2-rc.2', '0.5.2-rc.1') > 0)
  assert.ok(compareVersions('0.5.3-rc.1', '0.5.2') > 0)
})

test('isNewerVersion highlights first launch and upgrades, not repeats or downgrades', () => {
  assert.equal(isNewerVersion('0.5.2', null), true)
  assert.equal(isNewerVersion('0.5.2', '0.5.1'), true)
  assert.equal(isNewerVersion('v0.5.2', '0.5.2'), false)
  assert.equal(isNewerVersion('0.5.1', '0.5.2'), false)
  assert.equal(isNewerVersion('', '0.5.1'), false)
})

test('highlights once on first launch after update and collapses on the next launch', () => {
  const storage = memoryStorage({ [WHATS_NEW_STORAGE_KEY]: '0.5.1' })

  // Launch 1 after updating 0.5.1 -> 0.5.2
  const launch1 = createWhatsNewSession()
  assert.equal(claimWhatsNewHighlight('0.5.2', storage, launch1), true)
  assert.equal(readSeenVersion(storage), '0.5.2')

  // React 18 StrictMode double-mount within the same launch keeps it highlighted.
  assert.equal(claimWhatsNewHighlight('0.5.2', storage, launch1), true)

  // Launch 2 (fresh session) starts collapsed even if the user never clicked Collapse.
  const launch2 = createWhatsNewSession()
  assert.equal(claimWhatsNewHighlight('0.5.2', storage, launch2), false)

  // Subsequent update 0.5.2 -> 0.5.3 highlights once again.
  const launch3 = createWhatsNewSession()
  assert.equal(claimWhatsNewHighlight('0.5.3', storage, launch3), true)
  assert.equal(readSeenVersion(storage), '0.5.3')

  const launch4 = createWhatsNewSession()
  assert.equal(claimWhatsNewHighlight('0.5.3', storage, launch4), false)
})

test('dismissWhatsNewHighlight keeps panel collapsed for the rest of the session without downgrading stored version', () => {
  const storage = memoryStorage({ [WHATS_NEW_STORAGE_KEY]: '0.5.1' })
  const session = createWhatsNewSession()

  assert.equal(claimWhatsNewHighlight('0.5.2', storage, session), true)
  dismissWhatsNewHighlight('0.5.2', storage, session)
  assert.equal(claimWhatsNewHighlight('0.5.2', storage, session), false)
  assert.equal(readSeenVersion(storage), '0.5.2')

  // Running an older build does not overwrite the newer recorded seen version.
  const downgradeSession = createWhatsNewSession()
  dismissWhatsNewHighlight('0.5.0', storage, downgradeSession)
  assert.equal(readSeenVersion(storage), '0.5.2')
})

test('resolveReleaseNotes falls back cleanly when installed version is not in the bundled catalog', () => {
  const fallback = resolveReleaseNotes('0.9.0')
  assert.equal(fallback.hasBundledNotes, false)
  assert.equal(fallback.version, '0.9.0')
  assert.equal(fallback.title, 'Updated to v0.9.0')
  assert.deepEqual(fallback.highlights, [])
  assert.equal(fallback.releaseUrl, 'https://github.com/lightningpixel/modly/releases/tag/v0.9.0')

  assert.equal(githubReleaseUrl(''), 'https://github.com/lightningpixel/modly/releases')
})

test('handles unavailable or throwing storage safely', () => {
  const brokenStorage: StorageLike = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota exceeded') },
  }
  const session = createWhatsNewSession()
  assert.equal(readSeenVersion(brokenStorage), null)
  assert.equal(claimWhatsNewHighlight('0.5.2', brokenStorage, session), true)
  dismissWhatsNewHighlight('0.5.2', brokenStorage, session)
  assert.equal(claimWhatsNewHighlight('0.5.2', brokenStorage, session), false)
})
