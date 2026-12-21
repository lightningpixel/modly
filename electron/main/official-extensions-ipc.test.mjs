import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'

const require = createRequire(import.meta.url)

// The real handlers with their real local modules; only Electron is faked.
const code = buildSync({
  entryPoints: [resolve('electron/main/ipc-handlers.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  packages: 'external',
}).outputFiles[0].text

function loadHandlers(root, { platform = process.platform, arch = process.arch, axios } = {}) {
  const handlers = new Map()
  const module = { exports: {} }
  const app = { getPath: () => root, getAppPath: () => root, on: () => {}, isPackaged: false }
  const fakeProcess = Object.create(process, { platform: { value: platform }, arch: { value: arch } })
  vm.runInNewContext(code, {
    module, exports: module.exports, process: fakeProcess, console, Buffer, URL, setTimeout, clearTimeout,
    __dirname: root,
    require: (name) => {
      if (name === 'electron') return { app, ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: () => {} } }
      if (name === 'electron-updater') return { autoUpdater: { on: () => {} } }
      if (name === 'axios' && axios) return axios
      return require(name)
    },
  })
  module.exports.setupIpcHandlers({}, () => null)
  return handlers
}

test('extensions:list marks GitHub installs from official repositories as Official', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'modly-official-ipc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const extensionsDir = join(root, 'extensions')
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ extensionsDir }))

  function install(id, source) {
    mkdirSync(join(extensionsDir, id), { recursive: true })
    writeFileSync(join(extensionsDir, id, 'manifest.json'), JSON.stringify({
      id, source, nodes: [{ id: 'generate' }],
    }))
  }
  install('hunyuan3d-mini', 'https://github.com/lightningpixel/modly-hunyuan3d-mini-extension')
  install('trellis2', 'https://github.com/lightningpixel/modly-trellis2-gguf-extension')
  install('someone-else', 'https://github.com/someone/modly-hunyuan3d-mini-extension')

  const handlers = loadHandlers(root)

  const listed = await handlers.get('extensions:list')()
  assert.deepEqual(
    Object.fromEntries(listed.map((extension) => [extension.id, extension.trusted])),
    { 'hunyuan3d-mini': true, 'someone-else': false, trellis2: true },
  )
})

test('extensions:installFromGitHub refuses an unsupported OS before downloading', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'modly-official-ipc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const requests = []
  const handlers = loadHandlers(root, {
    platform: 'darwin',
    arch: 'arm64',
    axios: { get: async (url) => { requests.push(url); throw new Error('no network in tests') } },
  })

  const result = await handlers.get('extensions:installFromGitHub')(
    {}, 'https://github.com/LightningPixel/modly-trellis2-gguf-extension.git',
  )

  assert.equal(result.success, false)
  assert.match(result.error, /Trellis\.2 GGUF: Not supported on macOS/)
  assert.deepEqual(requests, [])
})
