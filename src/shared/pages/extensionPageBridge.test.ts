import test from 'node:test'
import assert from 'node:assert/strict'
import { answerPageCall, type PageBridgeHost } from './extensionPageBridge'

const saves: unknown[] = []
const host: PageBridgeHost = {
  list: async () => ({
    success: true,
    entries: [{
      id: 'library:Exports/a.glb', workspacePath: 'Exports/a.glb', displayName: 'a.glb', sourceScope: 'exports',
      capability: 'mesh', state: 'ready', previewKind: '3d-model', warnings: [], openable: true, updatedAt: '2026-01-01T00:00:00.000Z',
    }],
  }),
  read: async (path) => (path === 'Exports/a.glb' ? { success: true, bytes: new Uint8Array([1, 2]) } : { success: false, error: 'gone' }),
  save: async (request) => { saves.push(request); return { success: true, workspacePath: `Exports/${request.extensionId}/${request.name}` } },
  project: async (extensionId, request) => (request.action === 'delete' ? { success: false, error: 'locked' } : { success: true, result: [extensionId, request] }),
  task: async (extensionId, request) => ({ success: true, result: [extensionId, request] }),
}
const call = (method: string, params?: unknown) => answerPageCall('sketch-editor', { id: 7, method, params }, host)

test('a page lists the Library without the app’s internal fields', async () => {
  assert.deepEqual(await call('library.list'), {
    id: 7,
    result: [{ path: 'Exports/a.glb', name: 'a.glb', kind: 'mesh', updatedAt: '2026-01-01T00:00:00.000Z' }],
  })
})

test('a page reads an asset, and a failure comes back as an error', async () => {
  assert.deepEqual(await call('library.read', { path: 'Exports/a.glb' }), { id: 7, result: new Uint8Array([1, 2]) })
  assert.deepEqual(await call('library.read', { path: 'Exports/b.glb' }), { id: 7, error: 'gone' })
  assert.deepEqual(await call('library.read'), { id: 7, error: 'library.read needs a path' })
})

test('a save always goes to the page’s own extension, whatever it asks', async () => {
  const bytes = new Uint8Array([1])
  assert.deepEqual(await call('library.save', { name: 'x.glb', bytes, extensionId: 'other', overwrite: 'yes' }), {
    id: 7, result: { path: 'Exports/sketch-editor/x.glb' },
  })
  assert.deepEqual(saves, [{ extensionId: 'sketch-editor', name: 'x.glb', bytes, overwrite: false }])
  assert.deepEqual(await call('library.save', { name: 'x.glb', bytes: 'text' }), { id: 7, error: 'library.save needs bytes' })
})

test('a project call goes to the page’s own extension', async () => {
  assert.deepEqual(await call('projects.read', { name: 'castle', path: 'a.json', extensionId: 'other', action: 'delete' }), {
    id: 7, result: ['sketch-editor', { action: 'read', name: 'castle', path: 'a.json' }],
  })
  assert.deepEqual(await call('projects.delete', { name: 'castle' }), { id: 7, error: 'locked' })
})

test('a task call goes to the page’s own extension', async () => {
  assert.deepEqual(await call('tasks.cancel', { id: 'job', extensionId: 'other', action: 'run' }), {
    id: 7, result: ['sketch-editor', { action: 'cancel', id: 'job' }],
  })
})

test('an unknown call is an error, and noise is ignored', async () => {
  assert.deepEqual(await call('settings.get'), { id: 7, error: 'Modly has no page call named "settings.get"' })
  for (const message of [null, 'hello', {}, { id: '7', method: 'library.list' }]) {
    assert.equal(await answerPageCall('sketch-editor', message, host), null)
  }
})
