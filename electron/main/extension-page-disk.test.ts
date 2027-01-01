import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PageDiskGuard, PageStorageFolders } from './extension-page-disk'

const MB = 1024 * 1024
const GB = 1024 * MB

function setup() {
  const disk = { stored: 0, saved: 0, free: 500 * GB }
  const limits = new Map<string, number>()
  const stopped: string[] = []
  const questions: { used: number; answer: (allowed: boolean) => void }[] = []
  let counted = 0
  const guard = new PageDiskGuard({
    storedBytes: async (id) => (id === 'page' ? disk.stored : 0),
    savedBytes: async (id) => { counted++; return id === 'page' ? disk.saved : 0 },
    freeBytes: async () => disk.free,
    getLimit: (id) => limits.get(id),
    setLimit: (id, bytes) => { if (bytes === undefined) limits.delete(id); else limits.set(id, bytes) },
    ask: (_id, used) => new Promise((answer) => { questions.push({ used, answer }) }),
    stop: (id, reason) => { stopped.push(`${id} ${reason}`) },
  })
  const settle = () => new Promise((done) => setTimeout(done, 5))
  return { disk, limits, stopped, questions, guard, settle, counted: () => counted }
}

test('nobody is asked below 5 GB, and saves do not recount the files each time', async () => {
  const t = setup()
  for (let i = 0; i < 40; i++) await t.guard.allowSave('page', 100 * MB)
  t.disk.stored = GB - 1
  await t.guard.check(['page'])
  assert.deepEqual([t.questions.length, t.stopped, t.counted()], [0, [], 1])
})

test('browser storage and saved files count together, and a yes adds 5 GB', async () => {
  const t = setup()
  t.disk.stored = 3 * GB
  t.disk.saved = 3 * GB
  await t.guard.check(['page', 'other'])
  await t.settle()
  await t.guard.check(['page', 'other'])
  assert.deepEqual(t.questions.map((q) => q.used), [6 * GB])
  t.questions[0].answer(true)
  await t.settle()
  await t.guard.check(['page'])
  assert.deepEqual([t.limits.get('page'), t.questions.length, t.stopped], [11 * GB, 1, []])
})

test('files replaced again and again do not count twice', async () => {
  const t = setup()
  t.disk.saved = 400 * MB
  for (let i = 0; i < 100; i++) await t.guard.allowSave('page', 400 * MB)
  assert.equal(t.questions.length, 0)
})

test('a save waits for the answer; after a no, it fails and nobody is asked again', async () => {
  const t = setup()
  t.disk.saved = 5 * GB
  const saves = [t.guard.allowSave('page', MB), t.guard.allowSave('page', MB)].map((save) => save.then(() => 'saved', (e) => e.message))
  await t.settle()
  assert.equal(t.questions.length, 1)
  t.questions[0].answer(false)
  assert.deepEqual(await Promise.all(saves), Array(2).fill('The user did not allow this page to use more disk space'))
  await assert.rejects(t.guard.allowSave('page', 1))
  // A page that only failed to save is not closed.
  await t.guard.check(['page'])
  assert.deepEqual([t.questions.length, t.stopped], [1, []])
  // Once it made room, it can save again.
  t.disk.saved = GB
  await t.guard.allowSave('page', MB)
})

test('a page that fills its storage is closed on a no, and closed again if it goes on', async () => {
  const t = setup()
  t.disk.stored = 6 * GB
  await t.guard.check(['page'])
  await t.settle()
  t.questions[0].answer(false)
  await t.settle()
  assert.deepEqual(t.stopped, ['page refused'])
  await t.guard.check(['page'])
  assert.equal(t.stopped.length, 1, 'the user can open it again')
  t.disk.stored += 101 * MB
  await t.guard.check(['page'])
  await t.guard.check(['page'])
  assert.deepEqual([t.stopped.length, t.questions.length], [2, 1], 'closed once, then it can be opened again')
})

test('a page that keeps storing while the user is away is closed', async () => {
  const t = setup()
  t.disk.stored = 6 * GB
  await t.guard.check(['page'])
  await t.settle()
  t.disk.stored = 6.9 * GB
  await t.guard.check(['page'])
  assert.deepEqual(t.stopped, [])
  t.disk.stored = 7.1 * GB
  await t.guard.check(['page'])
  assert.deepEqual(t.stopped, ['page not-answered'])
})

test('on a nearly full disk, ongoing work can be saved but the disk cannot be filled', async () => {
  const t = setup()
  t.disk.free = 2 * GB
  await t.guard.allowSave('page', 60 * MB)
  await assert.rejects(t.guard.allowSave('page', 60 * MB), /5 GB free/)
  t.disk.stored = GB
  await t.guard.check(['page'])
  t.disk.stored += 90 * MB
  await t.guard.check(['page'])
  assert.deepEqual(t.stopped, [])
  t.disk.stored += 20 * MB
  await t.guard.check(['page'])
  await t.guard.check(['page'])
  assert.deepEqual(t.stopped, ['page disk-full'])
  t.disk.free = 50 * GB
  await t.guard.allowSave('page', 200 * MB)
})

test('an uninstalled page loses its allowance', async () => {
  const t = setup()
  t.limits.set('page', 50 * GB)
  t.guard.forget('page')
  assert.equal(t.limits.size, 0)
})

test('each page is charged for its own folders, those created later included', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'modly-disk-'))
  try {
    for (const id of ['1', '2', '3']) {
      await mkdir(join(userData, 'WebStorage', id, 'FileSystem'), { recursive: true })
      await writeFile(join(userData, 'WebStorage', id, 'FileSystem', 'f'), 'x'.repeat(Number(id) * 10))
    }
    let emit: (id: string, key: string) => void = () => {}
    let detach = () => {}
    const commands: unknown[] = []
    const protocol = {
      isAttached: () => true,
      attach: () => {},
      sendCommand: async (_method: string, params: object) => { commands.push(params) },
      on: (event: string, listener: (...args: never[]) => void) => {
        if (event === 'detach') detach = listener as never
        else emit = (id, storageKey) => (listener as (...args: unknown[]) => void)({}, 'Storage.storageBucketCreatedOrUpdated', { bucketInfo: { id, bucket: { storageKey } } })
      },
    }
    const folders = new PageStorageFolders(protocol as never, userData, () => 'file://')
    assert.equal(await folders.bytes('page'), 0)
    emit('1', 'modly-ext://page/^0file://')
    emit('2', 'modly-ext://other/^0file://')
    emit('3', 'modly-ext://page/^0file://')
    emit('../..', 'modly-ext://page/^0file://')
    assert.equal(await folders.bytes('page'), 40)
    assert.deepEqual(commands, [{ storageKey: 'modly-ext://page/^0file://', enable: true }])
    detach()
    await folders.bytes('page')
    assert.equal(commands.length, 2)
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})
