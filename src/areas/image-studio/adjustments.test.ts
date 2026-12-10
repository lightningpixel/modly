import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_ADJUSTMENTS,
  adjustedDimensions,
  applyToneToRgba,
  buildAutoLevelsLut,
  clampEnhance,
  formatEnhancePercent,
  hasAdjustments,
  isIdentityGeometry,
  previewDimensions,
  rotateBy,
  toggleFlipHorizontal,
  toggleFlipVertical,
  type AdjustmentState,
  type RotationDegrees,
} from './adjustments'

// Helper: apply a grid transform matching the backend order: rotate CW -> flip H -> flip V.
type Grid = number[][]

function rotateCWGrid(grid: Grid): Grid {
  const h = grid.length
  const w = grid[0].length
  return Array.from({ length: w }, (_, y) => Array.from({ length: h }, (_, x) => grid[h - 1 - x][y]))
}

function rotateCCWGrid(grid: Grid): Grid {
  const h = grid.length
  const w = grid[0].length
  return Array.from({ length: w }, (_, y) => Array.from({ length: h }, (_, x) => grid[x][w - 1 - y]))
}

function flipHGrid(grid: Grid): Grid {
  return grid.map((row) => [...row].reverse())
}

function flipVGrid(grid: Grid): Grid {
  return [...grid].reverse().map((row) => [...row])
}

function applyBackendGeometry(grid: Grid, state: AdjustmentState): Grid {
  let out = grid.map((row) => [...row])
  for (let steps = state.rotate / 90; steps > 0; steps -= 1) out = rotateCWGrid(out)
  if (state.flip_horizontal) out = flipHGrid(out)
  if (state.flip_vertical) out = flipVGrid(out)
  return out
}

const SAMPLE_GRID: Grid = [
  [1, 2, 3],
  [4, 5, 6],
]

test('D4 composition matches visible image transforms for every state and action', () => {
  const rotations: RotationDegrees[] = [0, 90, 180, 270]
  for (const rotate of rotations) {
    for (const flip_horizontal of [false, true]) {
      for (const flip_vertical of [false, true]) {
        const state: AdjustmentState = { ...DEFAULT_ADJUSTMENTS, rotate, flip_horizontal, flip_vertical }
        const current = applyBackendGeometry(SAMPLE_GRID, state)

        assert.deepEqual(applyBackendGeometry(SAMPLE_GRID, rotateBy(state, 90)), rotateCWGrid(current))
        assert.deepEqual(applyBackendGeometry(SAMPLE_GRID, rotateBy(state, 270)), rotateCCWGrid(current))
        assert.deepEqual(applyBackendGeometry(SAMPLE_GRID, toggleFlipHorizontal(state)), flipHGrid(current))
        assert.deepEqual(applyBackendGeometry(SAMPLE_GRID, toggleFlipVertical(state)), flipVGrid(current))
      }
    }
  }
})

test('isIdentityGeometry and hasAdjustments recognise identity and equivalent orientations', () => {
  assert.equal(isIdentityGeometry(DEFAULT_ADJUSTMENTS), true)
  assert.equal(hasAdjustments(DEFAULT_ADJUSTMENTS), false)

  // Rotate 180 + flip H + flip V is visually identical to the original image.
  const equivalentIdentity: AdjustmentState = {
    ...DEFAULT_ADJUSTMENTS,
    rotate: 180,
    flip_horizontal: true,
    flip_vertical: true,
  }
  assert.equal(isIdentityGeometry(equivalentIdentity), true)
  assert.equal(hasAdjustments(equivalentIdentity), false)

  // Any real orientation or tone change marks hasAdjustments true.
  assert.equal(hasAdjustments(rotateBy(DEFAULT_ADJUSTMENTS, 90)), true)
  assert.equal(hasAdjustments(toggleFlipHorizontal(DEFAULT_ADJUSTMENTS)), true)
  assert.equal(hasAdjustments({ ...DEFAULT_ADJUSTMENTS, auto_levels: true }), true)
  assert.equal(hasAdjustments({ ...DEFAULT_ADJUSTMENTS, brightness: 1.2 }), true)
  assert.equal(hasAdjustments({ ...DEFAULT_ADJUSTMENTS, contrast: 0.8 }), true)
})

test('adjustedDimensions swaps width and height on 90° and 270° rotations', () => {
  assert.deepEqual(adjustedDimensions(400, 200, 0), { width: 400, height: 200 })
  assert.deepEqual(adjustedDimensions(400, 200, 90), { width: 200, height: 400 })
  assert.deepEqual(adjustedDimensions(400, 200, 180), { width: 400, height: 200 })
  assert.deepEqual(adjustedDimensions(400, 200, 270), { width: 200, height: 400 })
})

test('previewDimensions caps large photos while keeping aspect ratio', () => {
  assert.deepEqual(previewDimensions(400, 300, 960), { width: 400, height: 300 })
  assert.deepEqual(previewDimensions(1920, 960, 960), { width: 960, height: 480 })
  assert.deepEqual(previewDimensions(1000, 2000, 960), { width: 480, height: 960 })
})

test('clampEnhance and formatEnhancePercent handle bounds and invalid numbers', () => {
  assert.equal(clampEnhance(0.01), 0.2)
  assert.equal(clampEnhance(5), 2.0)
  assert.equal(clampEnhance(Number.NaN), 1)
  assert.equal(formatEnhancePercent(1.25), '125%')
})

test('applyToneToRgba adjusts brightness and contrast while preserving alpha', () => {
  const rgba = new Uint8ClampedArray([
    100, 60, 40, 128,
    140, 140, 140, 255,
  ])

  const brighter = applyToneToRgba(rgba, { auto_levels: false, brightness: 1.5, contrast: 1 })
  assert.deepEqual(Array.from(brighter), [150, 90, 60, 128, 210, 210, 210, 255])

  const contrasted = applyToneToRgba(rgba, { auto_levels: false, brightness: 1, contrast: 1.5 })
  assert.ok(contrasted[0] < 100)
  assert.ok(contrasted[4] > 140)
  assert.equal(contrasted[3], 128)
  assert.equal(contrasted[7], 255)
})

test('buildAutoLevelsLut and applyToneToRgba stretch visible pixels and ignore transparent background', () => {
  // 2 transparent black pixels + 2 visible low-contrast pixels at 50 and 150.
  const rgba = new Uint8ClampedArray([
    0, 0, 0, 0,
    0, 0, 0, 0,
    50, 50, 50, 255,
    150, 150, 150, 255,
  ])
  const lut = buildAutoLevelsLut(rgba)
  assert.ok(lut !== null)
  assert.equal(lut[50], 0)
  assert.equal(lut[150], 255)

  const leveled = applyToneToRgba(rgba, { auto_levels: true, brightness: 1, contrast: 1 })
  assert.equal(leveled[3], 0)
  assert.equal(leveled[8], 0)
  assert.equal(leveled[12], 255)
  assert.equal(leveled[15], 255)

  // Fully transparent image returns null LUT and leaves pixels unchanged.
  const empty = new Uint8ClampedArray([10, 20, 30, 0])
  assert.equal(buildAutoLevelsLut(empty), null)
  assert.deepEqual(Array.from(applyToneToRgba(empty, { auto_levels: true, brightness: 1, contrast: 1 })), [10, 20, 30, 0])
})
