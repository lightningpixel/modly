import test from 'node:test'
import assert from 'node:assert/strict'
import { createMeshHistory, recordMeshEdit, stepBack } from '../../shared/stores/meshHistory'
import {
  FACE_CLICK_MAX_DELTA_PX,
  formatAutoOrientSummary,
  isFaceClick,
  normalizeFaceNormal,
  printUndoState,
} from './printOrientation'

test('isFaceClick distinguishes clicks from orbit drags', () => {
  assert.equal(isFaceClick(0), true)
  assert.equal(isFaceClick(FACE_CLICK_MAX_DELTA_PX), true)
  assert.equal(isFaceClick(FACE_CLICK_MAX_DELTA_PX + 1), false)
  assert.equal(isFaceClick(-1), false)
  assert.equal(isFaceClick(Number.NaN), false)
})

test('normalizeFaceNormal returns unit components and rejects zero/non-finite vectors', () => {
  const unit = normalizeFaceNormal({ x: 3, y: 0, z: 4 })
  assert.ok(unit)
  assert.ok(Math.abs(unit.normal_x - 0.6) < 1e-9)
  assert.equal(unit.normal_y, 0)
  assert.ok(Math.abs(unit.normal_z - 0.8) < 1e-9)

  assert.equal(normalizeFaceNormal({ x: 0, y: 0, z: 0 }), null)
  assert.equal(normalizeFaceNormal({ x: Number.NaN, y: -1, z: 0 }), null)
  assert.equal(normalizeFaceNormal({ x: Number.POSITIVE_INFINITY, y: 0, z: 0 }), null)
})

test('formatAutoOrientSummary describes rotated and already-optimal results', () => {
  assert.equal(
    formatAutoOrientSummary({ rotated: true, base_area_percent: 32.5, overhang_percent: 1.4 }),
    'Auto-oriented on plate (32.5% base contact, 1.4% overhang).',
  )
  assert.equal(
    formatAutoOrientSummary({ rotated: false, base_area_percent: 16.7, overhang_percent: 0 }),
    'Already in the best print orientation (0.0% overhang).',
  )
  assert.equal(formatAutoOrientSummary({ rotated: true }), 'Auto-oriented flat on the build plate.')
})

test('printUndoState picks the active history for current vs library sources', () => {
  const current = recordMeshEdit(createMeshHistory('/workspace/a.glb'), '/workspace/a.glb', '/workspace/a_rot.glb')
  const library = stepBack(
    recordMeshEdit(createMeshHistory('/workspace/lib.glb'), '/workspace/lib.glb', '/workspace/lib_flat.glb'),
  )

  assert.deepEqual(printUndoState('current', current, library), {
    canUndo: true,
    canRedo: false,
    undoCount: 1,
    redoCount: 0,
  })
  assert.deepEqual(printUndoState('library', current, library), {
    canUndo: false,
    canRedo: true,
    undoCount: 0,
    redoCount: 1,
  })
})
