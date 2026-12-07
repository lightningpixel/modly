import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

// GHSA-qxfr-hj5v-p352 finding 7: the renderer only reads files of the types the
// app uses, from the workspace, from what the user picked or dropped, or after
// the user approved it once.

async function load() {
  return import(new URL('./file-access.ts', import.meta.url).href)
}

const WORKSPACE = 'C:\\Users\\me\\Modly\\workspace'

async function setup(answers: boolean[] = []) {
  const { createFileAccess, FILE_ACCESS_DENIED } = await load()
  const storePath = path.join(mkdtempSync(path.join(tmpdir(), 'modly-file-access-')), 'file-access.json')
  const prompts: string[] = []
  const make = () => createFileAccess({
    storePath,
    platform: 'win32',
    getWorkspaceDir: () => WORKSPACE,
    confirm: async (filePath: string, use: string) => {
      prompts.push(`${use} ${filePath}`)
      return answers.shift() ?? false
    },
  })
  return { access: make(), make, prompts, storePath, FILE_ACCESS_DENIED }
}

test('workspace images and scene manifests are readable without asking', async () => {
  const { access, prompts } = await setup()
  assert.equal(await access.authorize(`${WORKSPACE}\\Workflows\\out.png`, 'read'), `${WORKSPACE}\\Workflows\\out.png`)
  await access.authorize(`${WORKSPACE}\\scenes\\a\\scene-manifest.json`, 'read')
  await access.authorize(`${WORKSPACE}\\Workflows`, 'list')
  assert.deepEqual(prompts, [])
})

test('other file types are refused everywhere, without asking', async () => {
  const { access, prompts } = await setup([true, true, true])
  access.grant('C:\\Users\\me', 'dir')
  for (const target of [
    'C:\\Users\\me\\.ssh\\id_ed25519',
    'C:\\Users\\me\\AppData\\Roaming\\Modly\\settings.json',
    `${WORKSPACE}\\notes.json`,
    'C:\\Users\\me\\Pictures\\scene-manifest.json',
  ]) {
    await assert.rejects(access.authorize(target, 'read'))
  }
  assert.deepEqual(prompts, [])
})

test('a picked file is readable, its neighbours are not', async () => {
  const { access, prompts, FILE_ACCESS_DENIED } = await setup([false])
  access.grant('D:\\Photos\\cat.jpg', 'file')
  assert.equal(await access.authorize('D:\\Photos\\cat.jpg', 'read'), 'D:\\Photos\\cat.jpg')
  // Windows paths compare case-insensitively.
  await access.authorize('d:\\photos\\CAT.JPG', 'read')
  await assert.rejects(access.authorize('D:\\Photos\\dog.jpg', 'read'), { message: FILE_ACCESS_DENIED })
  await assert.rejects(access.authorize('D:\\Photos', 'list'), { message: FILE_ACCESS_DENIED })
  assert.deepEqual(prompts, ['read D:\\Photos\\dog.jpg', 'list D:\\Photos'])
})

test('a picked folder covers its own files only, and .. does not escape it', async () => {
  const { access, prompts } = await setup()
  access.grant('D:\\Batch', 'dir')
  await access.authorize('D:\\Batch', 'list')
  await access.authorize('D:\\Batch\\001.png', 'read')
  await access.authorize('D:\\Batch\\a.txt', 'read')
  // Not its subfolders, nor its parent.
  await assert.rejects(access.authorize('D:\\Batch\\sub\\002.png', 'read'))
  await assert.rejects(access.authorize('D:\\Batch\\sub', 'list'))
  await assert.rejects(access.authorize('D:\\Batch\\..\\Secret\\x.png', 'read'))
  // A sibling folder that only starts with the same name is outside.
  await assert.rejects(access.authorize('D:\\Batch2\\x.png', 'read'))
  assert.deepEqual(prompts, [
    'read D:\\Batch\\sub\\002.png', 'list D:\\Batch\\sub', 'read D:\\Secret\\x.png', 'read D:\\Batch2\\x.png',
  ])
})

test('allowing a folder listing lets its own files be read, not deeper ones', async () => {
  const { access, prompts } = await setup([true, false])
  await access.authorize('E:\\Shots', 'list')
  await access.authorize('E:\\Shots\\001.png', 'read')
  await assert.rejects(access.authorize('E:\\Shots\\private\\x.png', 'read'))
  assert.deepEqual(prompts, ['list E:\\Shots', 'read E:\\Shots\\private\\x.png'])
})

test('an unknown path is asked once; allowing is remembered across restarts', async () => {
  const { access, make, prompts } = await setup([true])
  await access.authorize('E:\\Old\\input.webp', 'read')
  await access.authorize('E:\\Old\\input.webp', 'read')
  assert.deepEqual(prompts, ['read E:\\Old\\input.webp'])

  const afterRestart = make()
  await afterRestart.authorize('E:\\Old\\input.webp', 'read')
  assert.deepEqual(prompts, ['read E:\\Old\\input.webp'])
})

test('a refusal holds for the session, then the user is asked again after a restart', async () => {
  const { access, make, prompts, FILE_ACCESS_DENIED } = await setup([false])
  await assert.rejects(access.authorize('E:\\Old\\input.png', 'read'), { message: FILE_ACCESS_DENIED })
  await assert.rejects(access.authorize('E:\\Old\\input.png', 'read'), { message: FILE_ACCESS_DENIED })
  assert.equal(prompts.length, 1)

  await assert.rejects(make().authorize('E:\\Old\\input.png', 'read'))
  assert.equal(prompts.length, 2)
})

test('a read the user did not start never prompts, and does not count as a refusal', async () => {
  const { access, prompts, FILE_ACCESS_DENIED } = await setup([true])
  await assert.rejects(access.authorize('E:\\Old\\preview.png', 'read', { ask: false }), { message: FILE_ACCESS_DENIED })
  await assert.rejects(access.authorize('E:\\Old', 'list', { ask: false }), { message: FILE_ACCESS_DENIED })
  assert.deepEqual(prompts, [])
  // Allowed files stay readable without asking.
  await access.authorize(`${WORKSPACE}\\out.png`, 'read', { ask: false })
  // When the user then runs something with the file, they are asked.
  await access.authorize('E:\\Old\\preview.png', 'read')
  assert.deepEqual(prompts, ['read E:\\Old\\preview.png'])
  await access.authorize('E:\\Old\\preview.png', 'read', { ask: false })
})

test('picking a file the user refused earlier makes it readable', async () => {
  const { access } = await setup([false])
  await assert.rejects(access.authorize('E:\\Old\\input.png', 'read'))
  access.grant('E:\\Old\\input.png', 'file')
  await access.authorize('E:\\Old\\input.png', 'read')
})

test('simultaneous requests share one prompt, and prompts never overlap', async () => {
  const { createFileAccess } = await load()
  const storePath = path.join(mkdtempSync(path.join(tmpdir(), 'modly-file-access-')), 'file-access.json')
  let open = 0
  let maxOpen = 0
  const asked: string[] = []
  const access = createFileAccess({
    storePath,
    platform: 'win32',
    getWorkspaceDir: () => WORKSPACE,
    confirm: async (filePath: string) => {
      asked.push(filePath)
      open += 1
      maxOpen = Math.max(maxOpen, open)
      await new Promise((resolve) => setTimeout(resolve, 5))
      open -= 1
      return true
    },
  })
  await Promise.all([
    access.authorize('F:\\a.png', 'read'),
    access.authorize('F:\\a.png', 'read'),
    access.authorize('F:\\b.png', 'read'),
  ])
  assert.deepEqual(asked, ['F:\\a.png', 'F:\\b.png'])
  assert.equal(maxOpen, 1)
})

test('relative, empty and non-string paths are refused without asking', async () => {
  const { access, prompts } = await setup([true])
  for (const target of ['', '   ', 'images\\a.png', '..\\a.png', 42, null, undefined, 'C:\\a\0.png']) {
    await assert.rejects(access.authorize(target, 'read'))
  }
  assert.deepEqual(prompts, [])
})

test('grants survive a corrupted or foreign store file as "no grants"', async () => {
  const { make, storePath, prompts } = await setup([false, false])
  writeFileSync(storePath, '{ not json', 'utf-8')
  await assert.rejects(make().authorize('G:\\x.png', 'read'))
  writeFileSync(storePath, JSON.stringify({ grants: [{ path: 'relative\\x.png', kind: 'file' }, { path: 'G:\\y.png', kind: 'weird' }] }), 'utf-8')
  await assert.rejects(make().authorize('G:\\y.png', 'read'))
  assert.equal(prompts.length, 2)
})

test('the store keeps the latest grants only', async () => {
  const { createFileAccess } = await load()
  const storePath = path.join(mkdtempSync(path.join(tmpdir(), 'modly-file-access-')), 'file-access.json')
  const access = createFileAccess({
    storePath, platform: 'win32', maxGrants: 3, getWorkspaceDir: () => WORKSPACE, confirm: async () => false,
  })
  for (const name of ['a', 'b', 'c', 'd']) access.grant(`H:\\img\\${name}.png`, 'file')
  // Picking "b" again makes it the most recent.
  access.grant('H:\\img\\b.png', 'file')
  access.grant('H:\\img\\e.png', 'file')
  const saved = JSON.parse(readFileSync(storePath, 'utf-8')) as { grants: { path: string }[] }
  assert.deepEqual(saved.grants.map((g) => g.path), ['H:\\img\\d.png', 'H:\\img\\b.png', 'H:\\img\\e.png'])
})
