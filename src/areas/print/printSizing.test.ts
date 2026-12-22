import test from 'node:test'
import assert from 'node:assert/strict'
import { checkFit, type BuildVolume } from './printBed'
import {
  MAX_PRINT_SIZE_MM,
  MIN_PRINT_SIZE_MM,
  axisExtentMm,
  fitToPlatePlan,
  formatEditableMm,
  isTargetSizeUnchanged,
  previewScaledVolume,
  sanitizeTargetMm,
  setRealScaleParams,
  uniformScaleFactor,
} from './printSizing'

const MODEL: BuildVolume = { width: 40, depth: 30, height: 60 }
const PLATE: BuildVolume = { width: 256, depth: 256, height: 256 }

test('axisExtentMm reads width (x), height (y), depth (z), and longest side', () => {
  assert.equal(axisExtentMm(MODEL, 'x'), 40)
  assert.equal(axisExtentMm(MODEL, 'z'), 30)
  assert.equal(axisExtentMm(MODEL, 'y'), 60)
  assert.equal(axisExtentMm(MODEL, 'longest'), 60)
})

test('setting height = 120 mm scales all three axes uniformly and emits set_real_scale params', () => {
  const factor = uniformScaleFactor(MODEL, 'y', 120)
  assert.equal(factor, 2)

  const preview = previewScaledVolume(MODEL, 'y', 120)
  assert.deepEqual(preview, { width: 80, depth: 60, height: 120 })

  assert.deepEqual(setRealScaleParams('y', 120), {
    size: 120,
    unit: 'mm',
    dimension: 'y',
  })
})

test('sanitizeTargetMm clamps to printable bounds and rejects invalid values', () => {
  assert.equal(sanitizeTargetMm(0.2), MIN_PRINT_SIZE_MM)
  assert.equal(sanitizeTargetMm(5000), MAX_PRINT_SIZE_MM)
  assert.equal(sanitizeTargetMm(123.456), 123.46)
  assert.equal(sanitizeTargetMm(0), null)
  assert.equal(sanitizeTargetMm(-10), null)
  assert.equal(sanitizeTargetMm(Number.NaN), null)
})

test('fitToPlatePlan scales an oversized or small model uniformly to fit the constraining axis', () => {
  // Tall model: height hits the 220 mm ceiling first on a Prusa MK4 plate.
  const mk4: BuildVolume = { width: 250, depth: 210, height: 220 }
  const tall: BuildVolume = { width: 100, depth: 100, height: 440 }
  const plan = fitToPlatePlan(tall, mk4)
  assert.ok(plan)
  assert.equal(plan.axis, 'y')
  assert.equal(plan.sizeMm, 220)
  assert.equal(plan.scale, 0.5)
  assert.deepEqual(plan.resultSize, { width: 50, depth: 50, height: 220 })
  assert.equal(checkFit(plan.resultSize, mk4).fits, true)

  // Deep model: depth hits the 210 mm depth limit first.
  const deep: BuildVolume = { width: 100, depth: 420, height: 100 }
  const deepPlan = fitToPlatePlan(deep, mk4)
  assert.ok(deepPlan)
  assert.equal(deepPlan.axis, 'z')
  assert.equal(deepPlan.sizeMm, 210)
  assert.equal(checkFit(deepPlan.resultSize, mk4).fits, true)

  // Small model scales up cleanly to fill the plate.
  const small: BuildVolume = { width: 50, depth: 25, height: 25 }
  const smallPlan = fitToPlatePlan(small, PLATE)
  assert.ok(smallPlan)
  assert.equal(smallPlan.axis, 'x')
  assert.equal(smallPlan.sizeMm, 256)
  assert.equal(checkFit(smallPlan.resultSize, PLATE).fits, true)
})

test('fitToPlatePlan supports a margin and rejects degenerate inputs', () => {
  const plan = fitToPlatePlan({ width: 100, depth: 100, height: 100 }, { width: 200, depth: 200, height: 200 }, 10)
  assert.ok(plan)
  // width/depth lose 2 * 10 = 20 mm (180 mm available) while height has 190 mm.
  assert.equal(plan.sizeMm, 180)
  assert.equal(checkFit(plan.resultSize, { width: 200, depth: 200, height: 200 }).fits, true)

  assert.equal(fitToPlatePlan({ width: 0, depth: 10, height: 10 }, PLATE), null)
  assert.equal(fitToPlatePlan(MODEL, { width: 10, depth: 10, height: 10 }, 10), null)
})

test('uncalibrated models are never considered unchanged so Apply still calibrates them', () => {
  assert.equal(isTargetSizeUnchanged(MODEL, 'y', 60, true), true)
  assert.equal(isTargetSizeUnchanged(MODEL, 'y', 60.01, true), true)
  assert.equal(isTargetSizeUnchanged(MODEL, 'y', 65, true), false)
  assert.equal(isTargetSizeUnchanged(MODEL, 'y', 60, false), false)
  assert.equal(formatEditableMm(120), '120')
  assert.equal(formatEditableMm(45.67), '45.7')
})
