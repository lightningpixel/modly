import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_BRUSH_SIZE,
  DEFAULT_SOFTNESS,
  MAX_BRUSH_SIZE,
  MIN_BRUSH_SIZE,
  brushFalloff,
  canRedoMask,
  canUndoMask,
  clampBrushSize,
  clampSoftness,
  computeImageBox,
  createMaskHistory,
  currentMask,
  cursorDiameterPx,
  isMaskDirty,
  pushMaskSnapshot,
  redoMask,
  renderCompositeRgba,
  resetMaskHistory,
  resolveMaskOriginal,
  screenToImage,
  stampDab,
  stampStrokeSegment,
  undoMask,
  type MaskBuffer,
  type MaskSourceEntry,
} from './maskBrush'

function makeBuffer(width: number, height: number, fill = 0): MaskBuffer {
  const data = new Uint8ClampedArray(width * height)
  data.fill(fill)
  return { width, height, data }
}

test('brush size and softness clamp out-of-range and non-finite inputs', () => {
  assert.equal(clampBrushSize(1), MIN_BRUSH_SIZE)
  assert.equal(clampBrushSize(999), MAX_BRUSH_SIZE)
  assert.equal(clampBrushSize(Number.NaN), DEFAULT_BRUSH_SIZE)
  assert.equal(clampSoftness(-10), 0)
  assert.equal(clampSoftness(150), 100)
  assert.equal(clampSoftness(Number.POSITIVE_INFINITY), DEFAULT_SOFTNESS)
})

test('hard brush has sharp boundary; soft brush tapers smoothly from centre to edge', () => {
  assert.equal(brushFalloff(0, 10, 0), 1)
  assert.equal(brushFalloff(9.9, 10, 0), 1)
  assert.equal(brushFalloff(10, 10, 0), 0)

  assert.equal(brushFalloff(0, 10, 100), 1)
  assert.ok(Math.abs(brushFalloff(5, 10, 100) - 0.5) < 1e-6)
  assert.equal(brushFalloff(10, 10, 100), 0)

  // Softness 50% keeps the inner half solid and tapers the outer half.
  assert.equal(brushFalloff(4.9, 10, 50), 1)
  assert.ok(Math.abs(brushFalloff(7.5, 10, 50) - 0.5) < 1e-6)
})

test('keep mode paints erased pixels back and erase mode removes kept pixels', () => {
  const buf = makeBuffer(20, 20, 0)
  const kept = stampDab(buf, 10, 10, { mode: 'keep', size: 8, softness: 0 })
  assert.equal(kept, true)
  assert.equal(buf.data[10 * 20 + 10], 255)
  assert.equal(buf.data[0], 0)

  // Stamping the exact same keep dab again changes nothing.
  assert.equal(stampDab(buf, 10, 10, { mode: 'keep', size: 8, softness: 0 }), false)

  // Erasing the same region clears it back to 0.
  const erased = stampDab(buf, 10, 10, { mode: 'erase', size: 8, softness: 0 })
  assert.equal(erased, true)
  assert.equal(buf.data[10 * 20 + 10], 0)
})

test('soft keep dab produces partial feathering without overwriting stronger kept pixels', () => {
  const buf = makeBuffer(30, 30, 0)
  stampDab(buf, 15, 15, { mode: 'keep', size: 20, softness: 100 })
  const centre = buf.data[15 * 30 + 15]
  const mid = buf.data[15 * 30 + 20]
  const outside = buf.data[15 * 30 + 27]
  assert.ok(centre >= 250)
  assert.ok(mid > 80 && mid < 180, `expected mid-feather alpha, got ${mid}`)
  assert.equal(outside, 0)

  // Re-stamping nearby must never lower the already-kept centre pixel.
  stampDab(buf, 22, 15, { mode: 'keep', size: 20, softness: 100 })
  assert.ok(buf.data[15 * 30 + 15] >= centre)
})

test('stampStrokeSegment fills continuously between distant pointer points', () => {
  const buf = makeBuffer(60, 20, 0)
  const changed = stampStrokeSegment(buf, { x: 5, y: 10 }, { x: 55, y: 10 }, { mode: 'keep', size: 8, softness: 0 })
  assert.equal(changed, true)
  for (let x = 5; x <= 55; x++) {
    assert.equal(buf.data[10 * 60 + x], 255, `gap found at x=${x}`)
  }
})

test('mask history supports undo, redo, branch discard, depth cap and reset', () => {
  const initial = new Uint8ClampedArray([0, 0, 0, 0])
  let h = createMaskHistory(initial)
  assert.equal(canUndoMask(h), false)
  assert.equal(canRedoMask(h), false)
  assert.equal(isMaskDirty(h), false)

  // Pushing an identical mask is a no-op.
  h = pushMaskSnapshot(h, new Uint8ClampedArray([0, 0, 0, 0]))
  assert.equal(canUndoMask(h), false)

  h = pushMaskSnapshot(h, new Uint8ClampedArray([255, 0, 0, 0]))
  h = pushMaskSnapshot(h, new Uint8ClampedArray([255, 255, 0, 0]))
  assert.equal(canUndoMask(h), true)
  assert.equal(isMaskDirty(h), true)

  h = undoMask(h)
  assert.deepEqual([...currentMask(h)], [255, 0, 0, 0])
  assert.equal(canRedoMask(h), true)

  h = redoMask(h)
  assert.deepEqual([...currentMask(h)], [255, 255, 0, 0])
  assert.equal(canRedoMask(h), false)

  // Undoing and pushing a new edit drops the old redo branch.
  h = undoMask(h)
  h = pushMaskSnapshot(h, new Uint8ClampedArray([255, 0, 255, 0]))
  assert.equal(canRedoMask(h), false)
  assert.deepEqual([...currentMask(h)], [255, 0, 255, 0])

  // Reset pushes the initial mask (so reset itself is undoable!) and clears dirty.
  h = resetMaskHistory(h)
  assert.equal(isMaskDirty(h), false)
  assert.equal(canUndoMask(h), true)
  h = undoMask(h)
  assert.equal(isMaskDirty(h), true)
  assert.deepEqual([...currentMask(h)], [255, 0, 255, 0])

  // Depth cap drops oldest entries cleanly.
  let capped = createMaskHistory(new Uint8ClampedArray([0]))
  for (let v = 1; v <= 5; v++) {
    capped = pushMaskSnapshot(capped, new Uint8ClampedArray([v]), 2)
  }
  assert.equal(capped.snapshots.length, 3)
  assert.deepEqual([...currentMask(capped)], [5])
})

test('renderCompositeRgba outputs exact cutout or red-tinted overlay preview', () => {
  const orig = new Uint8ClampedArray([
    100, 150, 200, 255,
    40, 80, 120, 255,
  ])
  const mask = new Uint8ClampedArray([255, 0])
  const out = new Uint8ClampedArray(8)

  renderCompositeRgba(orig, mask, out, false)
  assert.deepEqual([...out], [100, 150, 200, 255, 40, 80, 120, 0])

  renderCompositeRgba(orig, mask, out, true)
  // Kept pixel stays unchanged and opaque.
  assert.deepEqual([...out.slice(0, 4)], [100, 150, 200, 255])
  // Erased pixel stays visible (opaque) and tinted strongly toward rose red.
  assert.equal(out[7], 255)
  assert.ok(out[4] > orig[4], 'erased pixel red channel should increase under overlay')
  assert.ok(out[5] < orig[5], 'erased pixel green channel should decrease under overlay')
})

test('coordinate mapping converts screen coords to image coords inside object-contain box', () => {
  const box = computeImageBox({ width: 400, height: 200 }, { width: 100, height: 100 })
  assert.deepEqual(box, { left: 100, top: 0, scale: 2 })
  const pt = screenToImage(160, 50, { left: 10, top: 10 }, box!)
  // (160 - 10 - 100) / 2 = 25, (50 - 10 - 0) / 2 = 20
  assert.deepEqual(pt, { x: 25, y: 20 })
  assert.equal(cursorDiameterPx(36, 2), 72)
  assert.equal(cursorDiameterPx(4, 0.2), 4)
})

test('resolveMaskOriginal walks back through chained remove_background and edit_mask entries', () => {
  const photo: MaskSourceEntry = { id: 'photo' }
  const cropped: MaskSourceEntry = { id: 'crop', op: 'crop', sourceId: 'photo' }
  const nobg: MaskSourceEntry = { id: 'nobg', op: 'remove_background', sourceId: 'crop', maskPath: '/m1.png' }
  const edited1: MaskSourceEntry = { id: 'ed1', op: 'edit_mask', sourceId: 'crop', maskPath: '/m2.png' }
  const edited2: MaskSourceEntry = { id: 'ed2', op: 'edit_mask', sourceId: 'ed1', maskPath: '/m3.png' }
  const entries = [edited2, edited1, nobg, cropped, photo]

  // Stops at crop (the unmasked image that remove_background ran on), never jumps across crop.
  assert.equal(resolveMaskOriginal(entries, nobg), cropped)
  assert.equal(resolveMaskOriginal(entries, edited1), cropped)
  assert.equal(resolveMaskOriginal(entries, edited2), cropped)
  assert.equal(resolveMaskOriginal(entries, photo), photo)

  // Missing parent falls back gracefully.
  const orphan: MaskSourceEntry = { id: 'o', op: 'edit_mask', sourceId: 'missing' }
  assert.equal(resolveMaskOriginal([orphan], orphan), orphan)
})
