import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function loadModule(entry) {
  const outfile = join(mkdtempSync(join(tmpdir(), 'modly-official-ext-test-')), 'module.cjs')
  const require = createRequire(import.meta.url)
  const result = buildSync({
    entryPoints: [resolve(entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  })
  writeFileSync(outfile, result.outputFiles[0].text, 'utf8')
  return require(outfile)
}

const {
  OFFICIAL_EXTENSIONS,
  findOfficialExtension,
  isOfficialExtensionSource,
  missingOfficialExtensions,
  unsupportedReason,
} = loadModule('src/shared/extensions/officialExtensions.ts')

const HUNYUAN = 'https://github.com/lightningpixel/modly-hunyuan3d-mini-extension'
const TURBO = 'https://github.com/lightningpixel/modly-hunyuan3d-mini-turbo-extension'
const TRELLIS = 'https://github.com/lightningpixel/modly-trellis2-gguf-extension'

const ids = (list) => list.map((extension) => extension.id).sort()

test('offers Hunyuan3D Mini, Mini Turbo and Trellis2 GGUF when nothing is installed', () => {
  assert.deepEqual(ids(missingOfficialExtensions([])), ['hunyuan3d-mini', 'hunyuan3d-mini-turbo', 'trellis2'])
  assert.deepEqual(OFFICIAL_EXTENSIONS.map((e) => e.source).sort(), [HUNYUAN, TURBO, TRELLIS])
})

test('the extension the Home starter installs is one of the official ones', () => {
  const starter = loadModule('src/areas/generate/imageTo3DWorkflow.ts')
  assert.equal(findOfficialExtension(starter.IMAGE_TO_3D_SOURCE)?.id, starter.IMAGE_TO_3D_EXTENSION_ID)
})

test('does not offer an extension already installed under its id, whatever the source', () => {
  const installed = [{ id: 'trellis2', source: 'local:///home/me/trellis' }]
  assert.deepEqual(ids(missingOfficialExtensions(installed)), ['hunyuan3d-mini', 'hunyuan3d-mini-turbo'])
})

test('does not offer a repository installed under another id', () => {
  const installed = [{ id: 'renamed', source: `${HUNYUAN}.git` }]
  assert.deepEqual(ids(missingOfficialExtensions(installed)), ['hunyuan3d-mini-turbo', 'trellis2'])
})

test('recognizes official repositories however the URL was typed', () => {
  assert.equal(isOfficialExtensionSource(HUNYUAN), true)
  assert.equal(isOfficialExtensionSource('https://github.com/LightningPixel/Modly-Trellis2-GGUF-Extension/'), true)
})

test('does not mark other sources as official', () => {
  assert.equal(isOfficialExtensionSource(undefined), false)
  assert.equal(isOfficialExtensionSource({ url: HUNYUAN }), false)
  assert.equal(isOfficialExtensionSource(`local://${HUNYUAN}`), false)
  assert.equal(isOfficialExtensionSource(`${HUNYUAN}-fork`), false)
  assert.equal(isOfficialExtensionSource('https://github.com/someone/modly-hunyuan3d-mini-extension'), false)
})

test('both Hunyuan3D Mini extensions install on every OS Modly ships for', () => {
  for (const source of [HUNYUAN, TURBO]) {
    for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64'], ['linux', 'x64'], ['linux', 'arm64']]) {
      assert.equal(unsupportedReason(findOfficialExtension(source), { platform, arch }), null, `${source} ${platform} ${arch}`)
    }
  }
})

test('Trellis2 GGUF installs only on x64 Windows and Linux', () => {
  const trellis = findOfficialExtension(TRELLIS)
  assert.equal(unsupportedReason(trellis, { platform: 'win32', arch: 'x64' }), null)
  assert.equal(unsupportedReason(trellis, { platform: 'linux', arch: 'x64' }), null)
  assert.equal(unsupportedReason(trellis, { platform: 'darwin', arch: 'arm64' }), 'Not supported on macOS')
  assert.equal(unsupportedReason(trellis, { platform: 'linux', arch: 'arm64' }), 'Needs an x64 processor')
})

test('nothing is blocked before the computer is known, or for unknown extensions', () => {
  assert.equal(unsupportedReason(findOfficialExtension(TRELLIS), null), null)
  assert.equal(unsupportedReason(undefined, { platform: 'darwin', arch: 'arm64' }), null)
})

test('a running install keeps its progress when the form clears install state', async () => {
  const { useExtensionsStore } = loadModule('src/shared/stores/extensionsStore.ts')
  let finish
  globalThis.window = {
    electron: {
      extensions: {
        onInstallProgress: () => {},
        offInstallProgress: () => {},
        installFromGitHub: () => new Promise((done) => { finish = done }),
      },
    },
  }

  const pending = useExtensionsStore.getState().installFromGitHub(TRELLIS)
  useExtensionsStore.getState().clearInstallState()
  assert.equal(useExtensionsStore.getState().installSource, TRELLIS)
  assert.equal(useExtensionsStore.getState().installProgress.step, 'downloading')

  finish({ success: false, error: 'setup failed' })
  await pending
  assert.equal(useExtensionsStore.getState().installError, 'setup failed')
  assert.equal(useExtensionsStore.getState().installSource, TRELLIS)

  useExtensionsStore.getState().clearInstallState()
  assert.equal(useExtensionsStore.getState().installError, null)
  assert.equal(useExtensionsStore.getState().installSource, null)
  delete globalThis.window
})
