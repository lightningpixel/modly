import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PREPARE_FOR_3D_PARAMS,
  clampPrepareMargin,
  hasEnabledPrepareStep,
  isDefaultPrepareParams,
  prepareNeedsSetup,
  prepareStepsSummary,
} from './prepareFor3d'

test('defaults enable all three steps with 10% margin and 1024 px resolution', () => {
  assert.deepEqual(DEFAULT_PREPARE_FOR_3D_PARAMS, {
    remove_background: true,
    auto_frame: true,
    margin: 10,
    resize: true,
    size: 1024,
  })
  assert.equal(hasEnabledPrepareStep(DEFAULT_PREPARE_FOR_3D_PARAMS), true)
  assert.equal(isDefaultPrepareParams(DEFAULT_PREPARE_FOR_3D_PARAMS), true)
  assert.equal(prepareNeedsSetup(DEFAULT_PREPARE_FOR_3D_PARAMS), true)
})

test('hasEnabledPrepareStep is false only when all three steps are turned off', () => {
  assert.equal(
    hasEnabledPrepareStep({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, remove_background: false, auto_frame: false, resize: false }),
    false,
  )
  assert.equal(
    hasEnabledPrepareStep({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, remove_background: false, auto_frame: false, resize: true }),
    true,
  )
})

test('prepareNeedsSetup skips download checks when background removal is disabled', () => {
  assert.equal(prepareNeedsSetup({ remove_background: false }), false)
  assert.equal(prepareNeedsSetup({ remove_background: true }), true)
})

test('clampPrepareMargin rounds and clamps to 0..40', () => {
  assert.equal(clampPrepareMargin(-5), 0)
  assert.equal(clampPrepareMargin(12.6), 13)
  assert.equal(clampPrepareMargin(99), 40)
  assert.equal(clampPrepareMargin(Number.NaN), 10)
})

test('isDefaultPrepareParams detects customized steps and options', () => {
  assert.equal(isDefaultPrepareParams({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, margin: 15 }), false)
  assert.equal(isDefaultPrepareParams({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, resize: false }), false)
  assert.equal(isDefaultPrepareParams({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, size: 512 }), false)
})

test('prepareStepsSummary describes active pipeline combinations clearly', () => {
  assert.equal(
    prepareStepsSummary(DEFAULT_PREPARE_FOR_3D_PARAMS),
    'Remove background → Auto-frame (10% margin) → 1024 × 1024 px',
  )
  assert.equal(
    prepareStepsSummary({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, remove_background: false, auto_frame: false, size: 768 }),
    'Resize to 768 px',
  )
  assert.equal(
    prepareStepsSummary({ ...DEFAULT_PREPARE_FOR_3D_PARAMS, remove_background: false, auto_frame: false, resize: false }),
    'Enable at least one step',
  )
})
