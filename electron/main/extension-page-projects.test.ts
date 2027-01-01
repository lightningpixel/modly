import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { handlePageProject, MAX_PROJECT_BYTES, MAX_PROJECT_FILES } from './extension-page-projects'
import { readPageAsset, savePageAsset } from './extension-pages'
import type { PageProjectRequest } from '../../src/shared/types/pageProjects'

const bytes = (text: string) => new TextEncoder().encode(text)
const file = (path: string, text = path) => ({ path, bytes: bytes(text) })

async function withWorkspace(run: (t: {
  workspace: string
  root: string
  call: (request: PageProjectRequest, id?: string) => Promise<unknown>
  fails: (request: PageProjectRequest, message: RegExp, id?: string) => Promise<void>
  text: (name: string, path: string) => Promise<string>
}) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), 'modly-projects-'))
  const trash = (path: string) => rename(path, join(workspace, 'trashed'))
  const call = async (request: PageProjectRequest, id = 'worlds') => {
    const reply = await handlePageProject(workspace, id, request, trash)
    if (!reply.success) throw new Error(reply.error)
    return reply.result
  }
  try {
    await run({
      workspace,
      root: join(workspace, 'Projects', 'worlds'),
      call,
      fails: async (request, message, id) => { await assert.rejects(call(request, id), message, JSON.stringify(request).slice(0, 200)) },
      text: async (name, path) => new TextDecoder().decode(await call({ action: 'read', name, path }) as Uint8Array),
    })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

test('a project keeps its folders, and a save replaces all of it', async () => {
  await withWorkspace(async ({ call, text, root }) => {
    assert.deepEqual(await call({ action: 'list' }), [])
    await call({ action: 'save', name: 'Château 1', files: [file('scene.json', '{}'), file('assets/trees/oak.glb'), file('a/b.txt', '')] })
    assert.deepEqual((await call({ action: 'files', name: 'Château 1' }) as { path: string }[]).map((f) => f.path).sort(), ['a/b.txt', 'assets/trees/oak.glb', 'scene.json'])
    assert.equal(await text('Château 1', 'assets/trees/oak.glb'), 'assets/trees/oak.glb')

    await call({ action: 'save', name: 'Château 1', files: [file('scene.json', 'v2')] })
    assert.deepEqual(await call({ action: 'files', name: 'Château 1' }), [{ path: 'scene.json', size: 2 }])
    assert.deepEqual(await readdir(root), ['Château 1'])
  })
})

test('one file is written without touching the others', async () => {
  await withWorkspace(async ({ call, text, root }) => {
    await call({ action: 'write', name: 'World', path: 'scenes/one.json', bytes: bytes('1') })
    await call({ action: 'write', name: 'World', path: 'scenes/two.json', bytes: bytes('2') })
    await call({ action: 'write', name: 'World', path: 'scenes/one.json', bytes: bytes('1b') })
    assert.equal(await text('World', 'scenes/one.json'), '1b')
    assert.equal(await text('World', 'scenes/two.json'), '2')
    assert.deepEqual(await readdir(root), ['World'])
  })
})

test('the last changed project comes first, even when the change is deep inside', async () => {
  await withWorkspace(async ({ call }) => {
    await call({ action: 'write', name: 'first', path: 'a/b.json', bytes: bytes('1') })
    await new Promise((done) => setTimeout(done, 20))
    await call({ action: 'write', name: 'second', path: 'a/b.json', bytes: bytes('1') })
    await new Promise((done) => setTimeout(done, 20))
    await call({ action: 'write', name: 'first', path: 'a/b.json', bytes: bytes('2') })
    assert.deepEqual((await call({ action: 'list' }) as { name: string }[]).map((p) => p.name), ['first', 'second'])
  })
})

test('names and paths cannot leave the project', async () => {
  await withWorkspace(async ({ call, fails, workspace }) => {
    await call({ action: 'save', name: 'ok', files: [] })
    await writeFile(join(workspace, 'secret.json'), 'SECRET')
    for (const name of ['..', '.', '', ' ', 'a/b', 'a\\b', '../other', 'C:', '.tmp-x', '.old-ok', 'CON', 'name.', 'name ', 'a\0b', 'x'.repeat(101), null, {}]) {
      for (const action of ['files', 'delete'] as const) await fails({ action, name }, /not a valid project name/)
      await fails({ action: 'save', name, files: [] }, /not a valid project name/)
      await fails({ action: 'write', name, path: 'a.json', bytes: bytes('x') }, /not a valid project name/)
    }
    for (const path of ['../../../secret.json', '..\\secret.json', '/etc/a.json', 'C:/a.json', 'a//b.json', './a.json', 'a/../b.json', 'nul.json', 'a/con/b.json', '.hidden.json', 'a:b.json', '', 'a/'.repeat(120) + 'b.json', 3]) {
      await fails({ action: 'write', name: 'ok', path, bytes: bytes('x') }, /not a valid|path is required/)
      await fails({ action: 'save', name: 'ok', files: [{ path, bytes: bytes('x') }] }, /not a valid|path is required/)
      await fails({ action: 'read', name: 'ok', path }, /not a valid|path is required/)
    }
    assert.deepEqual(await call({ action: 'files', name: 'ok' }), [])
  })
})

test('a page sees its own projects only, and not through the Library calls', async () => {
  await withWorkspace(async ({ workspace, call, fails }) => {
    await call({ action: 'save', name: 'mine', files: [file('a.json')] })
    assert.deepEqual(await call({ action: 'list' }, 'other'), [])
    await fails({ action: 'read', name: 'mine', path: 'a.json' }, /no project named/, 'other')
    await fails({ action: 'list' }, /page extension id/, '../worlds')
    assert.equal((await readPageAsset(workspace, 'Projects/worlds/mine/a.json')).success, false)
  })
})

test('links are neither followed nor listed', async (t) => {
  await withWorkspace(async ({ workspace, root, call, fails }) => {
    const outside = join(workspace, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'secret.json'), 'SECRET')
    await call({ action: 'save', name: 'ok', files: [file('a.json')] })
    // A junction needs no special right on Windows.
    try { await symlink(outside, join(root, 'ok', 'link'), 'junction') } catch { t.skip('links are not available'); return }
    await symlink(outside, join(root, 'linked'), 'junction')
    await fails({ action: 'read', name: 'ok', path: 'link/secret.json' }, /There is no/)
    await fails({ action: 'write', name: 'ok', path: 'link/new.json', bytes: bytes('x') }, /not a folder/)
    await fails({ action: 'files', name: 'linked' }, /no project named/)
    await fails({ action: 'write', name: 'linked', path: 'new.json', bytes: bytes('x') }, /no project named|EEXIST/)
    assert.deepEqual((await call({ action: 'files', name: 'ok' }) as { path: string }[]).map((f) => f.path), ['a.json'])
    assert.deepEqual((await call({ action: 'list' }) as { name: string }[]).map((p) => p.name), ['ok'])
    await call({ action: 'save', name: 'ok', files: [] })
    assert.deepEqual(await readdir(outside), ['secret.json'])
  })
})

test('a refused save leaves the project as it was', async () => {
  await withWorkspace(async ({ root, call, fails, text }) => {
    await call({ action: 'save', name: 'ok', files: [file('a.json', 'v1')] })
    const refused: [unknown, RegExp][] = [
      [[file('a.json', 'v2'), file('run.exe')], /not ".exe"/],
      [[file('a.json', 'v2'), { path: 'b.json', bytes: 'text' }], /has no content/],
      [[file('a.json', 'v2'), file('A.json')], /twice/],
      [[file('a.json', 'v2'), file('a.json/b.json')], /./],
      ['files', /list of files/],
      [[null], /path is required/],
      [Array.from({ length: MAX_PROJECT_FILES + 1 }, (_, i) => file(`${i}.json`, '')), /2000 files/],
    ]
    for (const [files, message] of refused) await fails({ action: 'save', name: 'ok', files }, message)
    assert.equal(await text('ok', 'a.json'), 'v1')
    assert.deepEqual(await readdir(root), ['ok'])
  })
})

test('writing file by file cannot go over the size of a project', async () => {
  await withWorkspace(async ({ root, call, fails }) => {
    await call({ action: 'save', name: 'big', files: [file('a.glb'), file('b.glb')] })
    await truncate(join(root, 'big', 'a.glb'), MAX_PROJECT_BYTES - 5)
    await fails({ action: 'write', name: 'big', path: 'c.json', bytes: bytes('1') }, /512 MB/)
    await call({ action: 'write', name: 'big', path: 'b.glb', bytes: bytes('12345') })
    await call({ action: 'write', name: 'big', path: 'a.glb', bytes: bytes('small') })
  })
})

test('an interrupted save is repaired by the next call', async () => {
  await withWorkspace(async ({ root, call, text }) => {
    await call({ action: 'save', name: 'ok', files: [file('a.json', 'v1')] })
    await mkdir(join(root, '.tmp-1'))
    await mkdir(join(root, '.old-5-ok'))
    await rename(join(root, 'ok'), join(root, '.old-10-ok'))
    assert.equal(await text('ok', 'a.json'), 'v1')
    await mkdir(join(root, '.old-11-ok'))
    assert.equal(await text('ok', 'a.json'), 'v1')
    assert.deepEqual(await readdir(root), ['ok'])
  })
})

test('a leftover in use blocks nothing, and never comes back as the project', { skip: process.platform !== 'win32' }, async () => {
  await withWorkspace(async ({ workspace, root, call, fails, text }) => {
    await call({ action: 'save', name: 'ok', files: [file('a.json', 'v1')] })
    await mkdir(join(root, '.old-1-ok'))
    await writeFile(join(root, '.old-1-ok', 'a.json'), 'v0')
    // Opened without sharing, as an antivirus does.
    const lock = spawn('powershell', ['-NoProfile', '-Command',
      `$f=[IO.File]::Open('${join(root, '.old-1-ok', 'a.json')}','Open','Read','None'); 'locked'; Start-Sleep 30`])
    try {
      await new Promise((locked) => lock.stdout.once('data', locked))
      await call({ action: 'save', name: 'ok', files: [file('a.json', 'v2')] })
      await call({ action: 'write', name: 'other', path: 'a.json', bytes: bytes('1') })
      assert.equal(await text('ok', 'a.json'), 'v2')
      const reply = await handlePageProject(workspace, 'worlds', { action: 'delete', name: 'ok' }, async () => assert.fail())
      assert.deepEqual(reply, { success: false, error: 'A file is in use by another program: try again' })
      assert.equal(await text('ok', 'a.json'), 'v2')
    } finally {
      const closed = new Promise((done) => lock.once('close', done))
      lock.kill()
      await closed
    }
    await call({ action: 'delete', name: 'ok' })
    await fails({ action: 'files', name: 'ok' }, /no project named/)
    assert.deepEqual(await readdir(root), ['other'])
  })
})

test('a page is never told where the workspace is', async () => {
  await withWorkspace(async ({ workspace, root, call }) => {
    await mkdir(join(workspace, 'Projects'))
    await writeFile(root, 'a file where the folder should be')
    const reply = await handlePageProject(workspace, 'worlds', { action: 'save', name: 'ok', files: [] }, async () => {})
    assert.match((reply as { error: string }).error, /^The file system refused this \(E[A-Z]+\)$/)
    await writeFile(join(workspace, 'Exports'), '')
    const saved = await savePageAsset(workspace, { extensionId: 'worlds', name: 'a.json', bytes: bytes('1') })
    assert.equal(saved.success, false)
    assert.ok(!JSON.stringify(saved).includes('modly-projects-'), JSON.stringify(saved))
    await call({ action: 'list' })
  })
})

test('calls made together run one after the other', async () => {
  await withWorkspace(async ({ root, call, text }) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2
      ? call({ action: 'save', name: 'ok', files: [file('a.json', `${i}`), file('b.json', `${i}`)] })
      : call({ action: 'write', name: 'ok', path: 'c.json', bytes: bytes(`${i}`) }))))
    assert.equal(await text('ok', 'a.json'), '19')
    assert.equal(await text('ok', 'b.json'), '19')
    assert.deepEqual(await readdir(root), ['ok'])
  })
})

test('a deleted project goes to the trash', async () => {
  await withWorkspace(async ({ workspace, call, fails }) => {
    await call({ action: 'save', name: 'ok', files: [file('a.json')] })
    await call({ action: 'delete', name: 'ok' })
    assert.ok(existsSync(join(workspace, 'trashed', 'a.json')))
    await fails({ action: 'delete', name: 'ok' }, /no project named/)
  })
})
