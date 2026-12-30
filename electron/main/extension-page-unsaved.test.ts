import test from 'node:test'
import assert from 'node:assert/strict'

import { hasUnsavedExtensionPage } from './extension-page-unsaved'

const page = (answer: () => Promise<unknown>, url = 'modly-ext://sketch/') => ({ url, executeJavaScript: answer })

test('an update waits for a page with unsaved changes, or one that does not answer', async () => {
  const clean = page(async () => false)
  assert.equal(await hasUnsavedExtensionPage([]), false)
  assert.equal(await hasUnsavedExtensionPage([clean, clean]), false)
  assert.equal(await hasUnsavedExtensionPage([clean, page(async () => true)]), true)
  assert.equal(await hasUnsavedExtensionPage([page(async () => { throw new Error('gone') })]), true)
  assert.equal(await hasUnsavedExtensionPage([page(() => new Promise(() => {}))], 10), true)
})

test('only extension pages are asked', async () => {
  const other = page(async () => { throw new Error('must not be asked') }, 'file:///index.html')
  assert.equal(await hasUnsavedExtensionPage([other]), false)
})
