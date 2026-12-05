import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

async function loadGuard() {
  return import(new URL('./extension-path-guard.ts', import.meta.url).href)
}

test('assertSafeExtensionId accepts conservative extension ids', async () => {
  const { assertSafeExtensionId } = await loadGuard()
  assert.equal(assertSafeExtensionId('mesh-process'), 'mesh-process')
  assert.equal(assertSafeExtensionId('image_model.v2'), 'image_model.v2')
  assert.equal(assertSafeExtensionId('kimodo-soma-rp'), 'kimodo-soma-rp')
})

test('assertSafeExtensionId rejects empty, traversal and absolute ids', async () => {
  const { assertSafeExtensionId } = await loadGuard()
  assert.throws(() => assertSafeExtensionId(''), /must not be empty/i)
  assert.throws(() => assertSafeExtensionId('.'), /is invalid/i)
  assert.throws(() => assertSafeExtensionId('..'), /is invalid/i)
  assert.throws(() => assertSafeExtensionId('../escape'), /path separators/i)
  assert.throws(() => assertSafeExtensionId('..\\escape'), /path separators/i)
  assert.throws(() => assertSafeExtensionId('/abs/path'), /absolute path|path separators/i)
})

test('assertSafeExtensionId rejects uppercase and unsupported characters', async () => {
  const { assertSafeExtensionId } = await loadGuard()
  assert.throws(() => assertSafeExtensionId('Mesh-Process'), /must match/i)
  assert.throws(() => assertSafeExtensionId('bad id'), /must match/i)
  assert.throws(() => assertSafeExtensionId('bad:id'), /must match/i)
})

test('resolveExtensionPathWithinRoot confines paths to root', async () => {
  const { resolveExtensionPathWithinRoot } = await loadGuard()
  const root = path.join('/tmp', 'extensions-root')
  assert.equal(resolveExtensionPathWithinRoot(root, 'mesh-process'), path.resolve(root, 'mesh-process'))
  assert.throws(() => resolveExtensionPathWithinRoot(root, '../escape'), /path separators/i)
})

test('resolvePathWithinRoot rejects canonical escapes', async () => {
  const { resolvePathWithinRoot } = await loadGuard()
  const root = path.join('/tmp', 'extensions-root')
  assert.equal(resolvePathWithinRoot(root, '.modly-backup-safe-123'), path.resolve(root, '.modly-backup-safe-123'))
  assert.throws(() => resolvePathWithinRoot(root, '../escape'), /escapes root/i)
})

test('resolvePathWithinRoot rejects leaves that resolve to the root itself', async () => {
  const { resolvePathWithinRoot } = await loadGuard()
  const root = path.join('/tmp', 'extensions-root')
  assert.throws(() => resolvePathWithinRoot(root, '.'), /escapes root/i)
  assert.throws(() => resolvePathWithinRoot(root, ''), /escapes root/i)
})

test('parseExtensionBackupName extracts ids with dashes and rejects foreign names', async () => {
  const { parseExtensionBackupName } = await loadGuard()
  assert.deepEqual(parseExtensionBackupName('.modly-backup-hunyuan3d-mini-1752580000000'), { extensionId: 'hunyuan3d-mini' })
  assert.deepEqual(parseExtensionBackupName('.modly-backup-x-1'), { extensionId: 'x' })
  assert.equal(parseExtensionBackupName('.modly-backup-noTimestamp'), null)
  assert.equal(parseExtensionBackupName('.modly-staging-x-1'), null)
  assert.equal(parseExtensionBackupName('regular-extension'), null)
})

test('buildExtensionBackupPath stays within root and rejects unsafe ids', async () => {
  const { buildExtensionBackupPath } = await loadGuard()
  const root = path.join('/tmp', 'extensions-root')
  assert.equal(buildExtensionBackupPath(root, 'mesh-process', '123'), path.resolve(root, '.modly-backup-mesh-process-123'))
  assert.throws(() => buildExtensionBackupPath(root, '../escape', '123'), /path separators/i)
})

test('assertSafeExtensionEntry accepts relative entries inside the extension', async () => {
  const { assertSafeExtensionEntry } = await loadGuard()
  assert.equal(assertSafeExtensionEntry('processor.js'), 'processor.js')
  assert.equal(assertSafeExtensionEntry('dist/processor.js'), 'dist/processor.js')
  assert.equal(assertSafeExtensionEntry('src\\main.py'), 'src\\main.py')
})

test('assertSafeExtensionEntry rejects entries that leave the extension folder', async () => {
  const { assertSafeExtensionEntry } = await loadGuard()
  assert.throws(() => assertSafeExtensionEntry('../other/processor.js'), /inside the extension folder/i)
  assert.throws(() => assertSafeExtensionEntry('dist\\..\\..\\evil.js'), /inside the extension folder/i)
  assert.throws(() => assertSafeExtensionEntry('/etc/evil.js'), /relative path/i)
  assert.throws(() => assertSafeExtensionEntry('C:\\Users\\me\\evil.js'), /relative path/i)
  assert.throws(() => assertSafeExtensionEntry('C:evil.js'), /relative path/i)
  assert.throws(() => assertSafeExtensionEntry('\\\\server\\share\\evil.js'), /relative path/i)
  assert.throws(() => assertSafeExtensionEntry(''), /non-empty/i)
  assert.throws(() => assertSafeExtensionEntry(42), /non-empty/i)
})

test('buildExtensionStagingPath stays within root and rejects unsafe ids', async () => {
  const { buildExtensionStagingPath } = await loadGuard()
  const root = path.join('/tmp', 'extensions-root')
  assert.equal(buildExtensionStagingPath(root, 'mesh-process', '42'), path.resolve(root, '.modly-staging-mesh-process-42'))
  assert.throws(() => buildExtensionStagingPath(root, '../escape', '42'), /path separators/i)
})
