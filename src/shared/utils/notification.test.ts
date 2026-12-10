import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildRunErrorNotification,
  showCompletionNotification,
  showRunErrorNotification,
} from './notification.ts'

test('a cancelled run never notifies', () => {
  assert.equal(
    buildRunErrorNotification({ title: 'Generation failed', error: 'aborted', cancelled: true }),
    null,
  )
})

test('body is the run name followed by the error message', () => {
  assert.deepEqual(
    buildRunErrorNotification({ title: 'Workflow run failed', name: 'Bake textures', error: 'CUDA out of memory' }),
    { title: 'Workflow run failed', body: 'Bake textures: CUDA out of memory' },
  )
})

test('without a name the body is just the error message', () => {
  assert.deepEqual(
    buildRunErrorNotification({ title: 'Generation failed', error: 'boom' }),
    { title: 'Generation failed', body: 'boom' },
  )
})

test('keeps only the first non-empty line of a multi-line error (e.g. a traceback)', () => {
  const n = buildRunErrorNotification({
    title: 'Generation failed',
    error: '\n  RuntimeError: weights missing  \nTraceback (most recent call last):\n  File "x.py"',
  })
  assert.equal(n?.body, 'RuntimeError: weights missing')
})

test('strips the generic "Error: " prefix String(err) adds, but keeps specific error types', () => {
  assert.equal(
    buildRunErrorNotification({ title: 't', error: new Error('Node failed') })?.body,
    'Node failed',
  )
  assert.equal(
    buildRunErrorNotification({ title: 't', error: String(new Error('Error: nested')) })?.body,
    'nested',
  )
  assert.equal(
    buildRunErrorNotification({ title: 't', error: String(new TypeError('bad input')) })?.body,
    'TypeError: bad input',
  )
})

test('truncates long messages with an ellipsis', () => {
  const body = buildRunErrorNotification({ title: 't', error: 'x'.repeat(500) })?.body ?? ''
  assert.equal(body.length, 120)
  assert.ok(body.endsWith('…'))
})

test('falls back to "Unknown error" for an empty or missing error', () => {
  assert.equal(buildRunErrorNotification({ title: 't', error: undefined })?.body, 'Unknown error')
  assert.equal(buildRunErrorNotification({ title: 't', name: 'triposr', error: '   ' })?.body, 'triposr: Unknown error')
})

test('showCompletionNotification and showRunErrorNotification forward runId metadata', async () => {
  const calls: Array<{ title: string; body: string; meta?: { runId?: string } }> = []
  const prevWindow = (globalThis as { window?: unknown }).window
  const prevDocument = (globalThis as { document?: unknown }).document
  ;(globalThis as { window?: unknown }).window = {
    electron: {
      notifications: {
        show: async (title: string, body: string, meta?: { runId?: string }) => {
          calls.push({ title, body, meta })
          return { success: true }
        },
      },
    },
  }
  ;(globalThis as { document?: unknown }).document = { hasFocus: () => false }
  try {
    await showCompletionNotification('Workflow run complete', 'Modly', 'wf-123')
    await showRunErrorNotification({ title: 'Generation failed', name: 'sf3d', error: 'OOM', runId: 'gen-456' })
    await showCompletionNotification('Plain notice')
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
    ;(globalThis as { document?: unknown }).document = prevDocument
  }

  assert.deepEqual(calls, [
    { title: 'Modly', body: 'Workflow run complete', meta: { runId: 'wf-123' } },
    { title: 'Generation failed', body: 'sf3d: OOM', meta: { runId: 'gen-456' } },
    { title: 'Modly', body: 'Plain notice', meta: undefined },
  ])
})
