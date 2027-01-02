import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import type { PageTask } from '../../src/shared/types/pageTasks'
import { EXTENSION_PAGE_HOST_SCRIPT } from './extension-page-host-script'
import { PageTasks, type BackendJob } from './extension-page-tasks'

function setup() {
  const t = {
    uses: ['gen3d'] as string[],
    answer: true,
    questions: [] as string[][],
    allowed: new Map<string, string[]>(),
    jobs: new Map<string, BackendJob>(),
    cancelled: [] as string[],
    news: [] as [string, PageTask][],
    warnings: [] as string[],
  }
  const tasks = new PageTasks({
    uses: async () => t.uses,
    getAllowed: (id) => t.allowed.get(id),
    setAllowed: (id, uses) => { if (uses) t.allowed.set(id, uses); else t.allowed.delete(id) },
    ask: async (_id, uses) => { t.questions.push(uses); return t.answer },
    allowDisk: async () => {},
    models: async (uses) => uses,
    start: async () => {
      const id = `job-${t.jobs.size + 1}`
      t.jobs.set(id, { status: 'pending', progress: 0 })
      return id
    },
    status: async (id) => t.jobs.get(id) ?? null,
    cancel: async (id) => { t.cancelled.push(id) },
    changed: (id, task) => { t.news.push([id, task]) },
    warn: (message) => { t.warnings.push(message) },
  })
  const run = (id = 'voxel', model: unknown = 'gen3d/generate') =>
    tasks.handle(id, { action: 'run', model, image: new Uint8Array([1]), prompt: undefined, params: {} })
  return { ...t, state: t, tasks, run }
}

test('the user is asked once per page, and again when the list of models grows', async () => {
  const t = setup()
  await Promise.all([t.run(), t.run()])
  await t.run()
  assert.deepEqual(t.questions, [['gen3d']])
  t.state.uses = ['gen3d', 'other']
  assert.equal((await t.run()).success, true)
  assert.deepEqual(t.questions, [['gen3d'], ['gen3d', 'other']])
})

test('a no holds until Modly restarts, and starts nothing', async () => {
  const t = setup()
  t.state.answer = false
  const refused = { success: false, error: 'The user did not allow this page to run models' }
  assert.deepEqual([await t.run(), await t.run()], [refused, refused])
  assert.deepEqual([t.questions.length, t.jobs.size], [1, 0])
})

test('a model the manifest does not list is refused without a question', async () => {
  const t = setup()
  for (const model of ['other/generate', 'gen3d-2/generate', '', null, ['gen3d']]) {
    assert.equal((await t.run('voxel', model)).success, false)
  }
  assert.deepEqual([t.questions.length, t.jobs.size], [0, 0])
})

test('a page neither sees nor cancels the tasks of another', async () => {
  const t = setup()
  await t.run('voxel')
  assert.deepEqual(await t.tasks.handle('spy', { action: 'list' }), { success: true, result: [] })
  assert.deepEqual(await t.tasks.handle('spy', { action: 'cancel', id: 'job-1' }), { success: false, error: 'This page has no such task' })
  assert.deepEqual(t.cancelled, [])
  await t.tasks.handle('voxel', { action: 'cancel', id: 'job-1' })
  assert.deepEqual(t.cancelled, ['job-1'])
})

test('a page follows its task, and never sees the details of a failure', async () => {
  const t = setup()
  await t.run()
  await t.run()
  t.jobs.set('job-1', { status: 'done', progress: 100, output_url: '/workspace/Exports/voxel/a.glb' })
  t.jobs.set('job-2', { status: 'error', progress: 5, error: 'Traceback C:\\Users\\me' })
  await t.tasks.check()
  await t.tasks.check()
  assert.deepEqual(t.news.map(([id, { status, path, error }]) => [id, status, path, error]), [
    ['voxel', 'done', 'Exports/voxel/a.glb', null],
    ['voxel', 'error', null, 'The model failed: see the Queue for details'],
  ])
  assert.match(t.warnings[0], /C:\\Users\\me/)
})

test('a task the backend forgot ends as an error', async () => {
  const t = setup()
  await t.run()
  t.jobs.clear()
  await t.tasks.check()
  assert.equal(t.news[0][1].status, 'error')
})

test('a page sends an image or a prompt, never both', async () => {
  const t = setup()
  const send = async (input: { image?: unknown; prompt?: unknown }) =>
    (await t.tasks.handle('voxel', { action: 'run', model: 'gen3d/generate', image: undefined, prompt: undefined, params: {}, ...input })).success
  assert.equal(await send({ prompt: 'a house' }), true)
  for (const bad of [{}, { prompt: 'a', image: new Uint8Array([1]) }, { prompt: ['a'] }, { prompt: 'a'.repeat(2001) }]) {
    assert.equal(await send(bad), false)
  }
})

test('a page cannot pile up calls while the user is asked', async () => {
  const t = setup()
  const results = await Promise.all(Array.from({ length: 50 }, () => t.run()))
  assert.equal(results.filter((result) => result.success).length, 5)
  assert.equal((await t.run()).success, true)
})

test('a task started while the extension is uninstalled is cancelled', async () => {
  const t = setup()
  let left = 2
  const host = (t.tasks as unknown as { host: { uses: () => Promise<string[]> } }).host
  host.uses = async () => { if (left-- === 0) throw new Error('gone'); return ['gen3d'] }
  assert.equal((await t.run()).success, false)
  assert.deepEqual(t.cancelled, ['job-1'])
})

test('a step never shows a disk path', async () => {
  const t = setup()
  const shown: (string | null)[] = []
  for (const step of ['Loading C:\\Users\\John Doe\\w.bin', 'Loading /home/me/w.bin', 'Sampling 12/50']) {
    await t.run()
    const id = `job-${t.jobs.size}`
    t.jobs.set(id, { status: 'running', progress: 1, step })
    await t.tasks.check()
    shown.push(t.news.at(-1)![1].step)
  }
  assert.deepEqual(shown, ['Loading …', 'Loading …', 'Sampling 12/50'])
})

test('uninstalling cancels the tasks and takes the permission back', async () => {
  const t = setup()
  await t.run()
  await t.tasks.forget('voxel')
  assert.deepEqual([t.cancelled, t.allowed.size], [['job-1'], 0])
  assert.deepEqual(await t.tasks.handle('voxel', { action: 'list' }), { success: true, result: [] })
})

test('the page’s task object follows the news, even when they come before the reply', async () => {
  const state = { id: 'a', model: 'gen3d/generate', status: 'pending', progress: 0, step: null, path: null, error: null }
  const replies: { id: number }[] = []
  const port = { onmessage: (_: unknown) => {}, postMessage: (message: { id: number }) => { replies.push(message) } }
  let connect = (_: unknown): void => {}
  const parent = { postMessage() {} }
  const window = { parent, addEventListener: (_: string, listener: typeof connect) => { connect = listener }, removeEventListener() {} } as Record<string, any>
  vm.runInNewContext(EXTENSION_PAGE_HOST_SCRIPT, { window, Uint8Array, ArrayBuffer, Blob, TextEncoder, reportError: console.error })
  connect({ source: parent, data: { type: 'modly:connect', info: {} }, ports: [port] })
  const say = (data: unknown) => port.onmessage({ data })
  const settle = () => new Promise((done) => setTimeout(done, 5))

  const running = window.modly.tasks.run({ model: 'gen3d/generate', image: new Uint8Array([1]) })
  await settle()
  say({ event: 'task', task: { ...state, status: 'running', progress: 10 } })
  say({ id: replies[0].id, result: state })
  const task = await running
  const seen: number[] = []
  task.onProgress(({ progress }: { progress: number }) => seen.push(progress))
  say({ event: 'task', task: { ...state, status: 'running', progress: 60 } })
  say({ event: 'task', task: { ...state, status: 'done', progress: 100, path: 'Exports/voxel/a.glb' } })
  assert.deepEqual(seen, [60, 100])
  assert.equal((await task.result).path, 'Exports/voxel/a.glb')
})
