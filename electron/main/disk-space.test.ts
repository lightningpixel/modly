import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readDiskSpace, resolveExistingAncestor, statfsToDiskSpace } from './disk-space'

test('resolveExistingAncestor walks up until an existing parent is found', () => {
  const existing = new Set(['/volumes/fast', '/volumes', '/'])
  assert.equal(
    resolveExistingAncestor('/volumes/fast/modly/models', (p) => existing.has(p)),
    '/volumes/fast',
  )
  assert.equal(resolveExistingAncestor('', () => true), null)
  assert.equal(resolveExistingAncestor('/nowhere/at/all', () => false), null)
})

test('statfsToDiskSpace converts block counts to bytes and rejects invalid values', () => {
  assert.deepEqual(
    statfsToDiskSpace('/data/models', { bsize: 4096, blocks: 1000, bavail: 250 }),
    { path: '/data/models', total: 4_096_000, free: 1_024_000 },
  )
  // bavail clamped to total if a filesystem reports anomalous counts
  assert.deepEqual(
    statfsToDiskSpace('/data/models', { bsize: 4096, blocks: 100, bavail: 150 }),
    { path: '/data/models', total: 409_600, free: 409_600 },
  )
  assert.equal(statfsToDiskSpace('/data/models', { bsize: 0, blocks: 100, bavail: 50 }), null)
  assert.equal(statfsToDiskSpace('/data/models', { bsize: 4096, blocks: -1, bavail: 50 }), null)
})

test('readDiskSpace falls back to existing ancestor and swallows statfs errors', async () => {
  const probed: string[] = []
  const info = await readDiskSpace('/data/new/models', {
    exists: (p) => p === '/data',
    statfsFn: async (p) => {
      probed.push(p)
      return { bsize: 4096, blocks: 500, bavail: 200 }
    },
  })
  assert.deepEqual(probed, ['/data'])
  assert.deepEqual(info, { path: '/data/new/models', total: 2_048_000, free: 819_200 })

  const failed = await readDiskSpace('/data/models', {
    exists: () => true,
    statfsFn: async () => { throw new Error('EACCES') },
  })
  assert.equal(failed, null)
})

test('readDiskSpace inspects a real temporary directory via statfs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'modly-disk-space-'))
  try {
    const missingChild = join(root, 'not-created-yet', 'models')
    const info = await readDiskSpace(missingChild)
    assert.ok(info !== null)
    assert.equal(info?.path, missingChild)
    assert.ok((info?.total ?? 0) > 0)
    assert.ok((info?.free ?? -1) >= 0 && (info?.free ?? Infinity) <= (info?.total ?? 0))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
