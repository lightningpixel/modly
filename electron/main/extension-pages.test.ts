import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EXTENSION_PAGE_CLEAR_SCRIPT } from './extension-page-clear-script'
import {
  EXTENSION_PAGE_CSP, listPageAssets, readPageAsset, respondToExtensionPageRequest, savePageAsset, validatePageManifest,
} from './extension-pages'

const MANIFEST = { id: 'sketch-editor', name: 'Sketch Editor', type: 'page', entry: 'ui/index.html' }

async function withExtension(run: (request: (path: string) => ReturnType<typeof respondToExtensionPageRequest>, dir: string) => Promise<void>, manifest: object = MANIFEST): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'modly-page-'))
  const dir = join(root, 'sketch-editor')
  await mkdir(join(dir, 'ui', 'assets'), { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'ui', 'index.html'), '<p>page</p>')
  await writeFile(join(dir, 'ui', 'assets', 'app.js'), 'export {}')
  await writeFile(join(dir, 'ui', '.env'), 'SECRET')
  await writeFile(join(dir, 'secret.txt'), 'SECRET')
  await writeFile(join(root, 'outside.txt'), 'SECRET')
  try {
    await run((path) => respondToExtensionPageRequest(`modly-ext://sketch-editor${path}`, (id) => (id === 'sketch-editor' ? dir : null)), dir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('a page manifest needs a URL-safe id, an .html entry, path-only icon data and no nodes', () => {
  assert.equal(validatePageManifest(MANIFEST), 'ui/index.html')
  assert.equal(validatePageManifest({ id: 'a', type: 'page' }), 'index.html')
  assert.equal(validatePageManifest({ ...MANIFEST, icon: 'M4 5h16v14H4z' }), 'ui/index.html')
  // These would not survive as the host of a URL.
  for (const id of ['Sketch', '3d', '123', 'sketch.1', 'my_page', '-a', '', undefined]) {
    assert.throws(() => validatePageManifest({ ...MANIFEST, id }), /page extension id/, String(id))
  }
  for (const entry of ['../index.html', '/etc/index.html', 'C:\\index.html', 'app.js', '']) {
    assert.throws(() => validatePageManifest({ ...MANIFEST, entry }), /entry/, entry)
  }
  assert.throws(() => validatePageManifest({ ...MANIFEST, icon: '"/><script>' }), /icon/)
  assert.equal(validatePageManifest({ ...MANIFEST, opens: ['glb', 'vox'] }), 'ui/index.html')
  for (const opens of ['glb', ['.glb'], ['GLB'], [''], [1], {}]) {
    assert.throws(() => validatePageManifest({ ...MANIFEST, opens }), /"opens"/, JSON.stringify(opens))
  }
  assert.equal(validatePageManifest({ ...MANIFEST, keepAlive: false }), 'ui/index.html')
  assert.throws(() => validatePageManifest({ ...MANIFEST, keepAlive: 'no' }), /"keepAlive"/)
  assert.throws(() => validatePageManifest({ ...MANIFEST, nodes: [{ id: 'x' }] }), /cannot declare nodes/)
})

test('the page serves its own folder, with the policy that keeps it offline', async () => {
  await withExtension(async (request) => {
    const index = await request('/')
    assert.equal(index.status, 200)
    assert.equal(String(index.body), '<p>page</p>')
    assert.equal(index.headers['content-type'], 'text/html; charset=utf-8')
    assert.equal(index.headers['content-security-policy'], EXTENSION_PAGE_CSP)
    assert.equal((await request('/assets/app.js')).headers['content-type'], 'text/javascript; charset=utf-8')
    assert.match(String((await request('/__modly/host.js')).body), /window\.modly/)
    assert.doesNotMatch(EXTENSION_PAGE_CSP, /https?:|127\.0\.0\.1|script-src[^;]*unsafe-inline/)
  })
})

test('nothing outside the page folder is served, links included', async () => {
  await withExtension(async (request, dir) => {
    const links = await symlink(join(dir, 'secret.txt'), join(dir, 'ui', 'link.txt')).then(() => true, () => false)
    const paths = ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..%5csecret.txt', '/.env', '/missing.js', '/assets', '/%00', '/%']
    for (const path of links ? [...paths, '/link.txt'] : paths) {
      const response = await request(path)
      assert.notEqual(response.status, 200, path)
      assert.equal(response.body, null, path)
    }
  })
})

test('only an installed page extension is served', async () => {
  await withExtension(async (request) => {
    assert.equal((await request('/')).status, 404)
  }, { ...MANIFEST, type: 'process' })
  assert.equal((await respondToExtensionPageRequest('modly-ext://unknown/', () => null)).status, 404)
})

test('a page reads Library assets and nothing else', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'modly-ws-'))
  try {
    await mkdir(join(workspace, 'Exports'), { recursive: true })
    await writeFile(join(workspace, 'Exports', 'a.glb'), 'glTF')
    await writeFile(join(workspace, 'private.json'), 'SECRET')
    const read = await readPageAsset(workspace, 'Exports/a.glb')
    assert.ok(read.success && Buffer.from(read.bytes).toString() === 'glTF')
    for (const path of ['private.json', 'Exports/../private.json', '/etc/passwd', 'Exports', 'Exports/none.glb', 42]) {
      assert.equal((await readPageAsset(workspace, path)).success, false, String(path))
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a page saves to its own Exports folder, never over another file unless asked', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'modly-ws-'))
  const save = (name: string, text: string, overwrite = false, extensionId = 'sketch-editor') =>
    savePageAsset(workspace, { extensionId, name, bytes: new TextEncoder().encode(text), overwrite })
  const dir = join(workspace, 'Exports', 'sketch-editor')
  try {
    assert.deepEqual(await save('house.txt', 'one'), { success: true, workspacePath: 'Exports/sketch-editor/house.txt' })
    assert.deepEqual(await save('house.txt', 'two'), { success: true, workspacePath: 'Exports/sketch-editor/house-2.txt' })
    assert.deepEqual(await save('house.txt', 'three', true), { success: true, workspacePath: 'Exports/sketch-editor/house.txt' })
    assert.equal(await readFile(join(dir, 'house.txt'), 'utf-8'), 'three')
    for (const name of ['../x.glb', 'a/b.glb', 'a\\b.glb', '.hidden.glb', 'run.bat', 'run.exe', 'page.html', 'glb', 'con.glb', 'x.glb ', '']) {
      assert.equal((await save(name, 'x')).success, false, name)
    }
    assert.equal((await save('empty.glb', '')).success, false)
    assert.equal((await save('x.glb', 'x', false, '../../elsewhere')).success, false)
    assert.deepEqual((await readdir(dir)).sort(), ['house-2.txt', 'house.txt'])
    // The Library has no type for .txt, but the page finds its files again.
    const listed = await listPageAssets(workspace)
    assert.ok(listed.success)
    assert.deepEqual(listed.entries.map((e) => [e.workspacePath, e.capability]), [
      ['Exports/sketch-editor/house-2.txt', undefined],
      ['Exports/sketch-editor/house.txt', undefined],
    ])
    assert.equal((await save('Château (v2).txt', 'x')).success, true)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the cleanup page is served once the extension is uninstalled', async () => {
  const get = (path: string) => respondToExtensionPageRequest(`modly-ext://sketch-editor${path}`, () => null)
  const html = await get('/__modly/clear.html')
  assert.equal(html.status, 200)
  assert.match(String(html.headers['content-type']), /text\/html/)
  assert.equal((await get('/__modly/clear.js')).status, 200)
  assert.equal((await get('/index.html')).status, 404)
})

test('the cleanup page only erases on the order of the app', async () => {
  let onMessage: (event: unknown) => Promise<void> = async () => {}
  let erased = 0
  const parent = { postMessage: () => {} }
  const window = {
    parent,
    addEventListener: (_: string, listener: typeof onMessage) => { onMessage = listener },
    removeEventListener: () => {},
  }
  const run = new Function('window', 'localStorage', 'indexedDB', 'caches', 'navigator', EXTENSION_PAGE_CLEAR_SCRIPT)
  run(window, { clear: () => { erased++ } }, { databases: async () => [] }, undefined, {})
  assert.equal(erased, 0)
  await onMessage({ source: {}, data: { type: 'modly:clear' } })
  assert.equal(erased, 0)
  await onMessage({ source: parent, data: { type: 'modly:clear' } })
  assert.equal(erased, 1)
})

test('a page cannot take a name every object has, nor list bad model ids', () => {
  const page = { id: 'sketch', entry: 'index.html' }
  assert.throws(() => validatePageManifest({ ...page, id: 'constructor' }), /reserved/)
  assert.equal(validatePageManifest({ ...page, uses: ['trellis2'] }), 'index.html')
  for (const uses of ['trellis2', ['../up'], ['a,b'], [1], Array(11).fill('a')]) {
    assert.throws(() => validatePageManifest({ ...page, uses }), /"uses"/)
  }
})
