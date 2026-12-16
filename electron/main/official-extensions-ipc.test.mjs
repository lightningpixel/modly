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

  const handlers = new Map()
  const module = { exports: {} }
  const app = { getPath: () => root, getAppPath: () => root, on: () => {}, isPackaged: false }
  vm.runInNewContext(code, {
    module, exports: module.exports, process, console, Buffer, URL, setTimeout, clearTimeout,
    __dirname: root,
    require: (name) => {
      if (name === 'electron') return { app, ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: () => {} } }
      if (name === 'electron-updater') return { autoUpdater: { on: () => {} } }
      return require(name)
    },
  })
  module.exports.setupIpcHandlers({}, () => null)

  const listed = await handlers.get('extensions:list')()
  assert.deepEqual(
    Object.fromEntries(listed.map((extension) => [extension.id, extension.trusted])),
    { 'hunyuan3d-mini': true, 'someone-else': false, trellis2: true },
  )
})
