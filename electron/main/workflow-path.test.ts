import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

async function loadWorkflowPath() {
  return import(new URL('./workflow-path.ts', import.meta.url).href)
}

const root = path.join('/tmp', 'workflows-root')

test('resolveWorkflowFile maps an id to <id>.json inside the workflows folder', async () => {
  const { resolveWorkflowFile } = await loadWorkflowPath()
  const id = '3f2b9c1e-8d4a-4f6b-9a7e-2c1d5e8f0a3b'
  assert.equal(resolveWorkflowFile(root, id), path.resolve(root, `${id}.json`))
  assert.equal(resolveWorkflowFile(root, 'my workflow'), path.resolve(root, 'my workflow.json'))
})

test('resolveWorkflowFile rejects ids that leave the workflows folder', async () => {
  // GHSA-qxfr-hj5v-p352 finding 4: an imported file chooses its own id.
  const { resolveWorkflowFile } = await loadWorkflowPath()
  for (const id of [
    '../../Microsoft/Windows/Start Menu/x',
    '..\\..\\evil',
    '/etc/evil',
    'C:\\Users\\me\\evil',
    'C:evil',
    'sub/dir',
    '..',
    '.',
    '',
    '   ',
    'nul\0byte',
  ]) {
    assert.throws(() => resolveWorkflowFile(root, id), /invalid workflow id/i, `accepted ${JSON.stringify(id)}`)
  }
})

test('resolveWorkflowFile rejects ids that are not strings', async () => {
  const { resolveWorkflowFile } = await loadWorkflowPath()
  assert.throws(() => resolveWorkflowFile(root, undefined), /invalid workflow id/i)
  assert.throws(() => resolveWorkflowFile(root, 42), /invalid workflow id/i)
  assert.throws(() => resolveWorkflowFile(root, { id: 'x' }), /invalid workflow id/i)
})
