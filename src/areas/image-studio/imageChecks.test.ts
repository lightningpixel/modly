import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analysisSampleDimensions,
  analyzeImageForChecks,
  countSignificantSubjects,
  extractAlphaPlane,
  resolveCheckFix,
} from './imageChecks'

function makeAlpha(
  width: number,
  height: number,
  rects: Array<[number, number, number, number, number?]>,
  bg = 0,
): Uint8Array {
  const alpha = new Uint8Array(width * height).fill(bg)
  for (const [x0, y0, x1, y1, value = 255] of rects) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        alpha[y * width + x] = value
      }
    }
  }
  return alpha
}

test('clean centered high-res cutout produces zero warnings', () => {
  const alpha = makeAlpha(100, 100, [[15, 15, 85, 85]])
  const report = analyzeImageForChecks({
    width: 1024,
    height: 1024,
    alpha,
    sampleWidth: 100,
    sampleHeight: 100,
  })
  assert.equal(report.hasTransparency, true)
  assert.deepEqual(report.warnings, [])
})

test('small cutout with subject cut at the edge triggers both low_resolution and subject_touches_edge', () => {
  const alpha = makeAlpha(100, 100, [[40, 20, 100, 80]])
  const report = analyzeImageForChecks({
    width: 300,
    height: 300,
    alpha,
    sampleWidth: 100,
    sampleHeight: 100,
  })
  assert.deepEqual(
    report.warnings.map((w) => w.id),
    ['low_resolution', 'subject_touches_edge'],
  )
  assert.deepEqual(report.warnings[1].edges, ['right'])
  assert.match(report.warnings[0].title, /300 × 300/)
  assert.match(report.warnings[1].title, /right edge/)
})

test('opaque images only run resolution check and never false-trigger edge checks', () => {
  // Opaque RGBA (all alpha = 255) at 1024x1024 should produce zero warnings.
  const opaqueAlpha = new Uint8Array(64 * 64).fill(255)
  const cleanOpaque = analyzeImageForChecks({
    width: 1024,
    height: 1024,
    alpha: opaqueAlpha,
    sampleWidth: 64,
    sampleHeight: 64,
  })
  assert.equal(cleanOpaque.hasTransparency, false)
  assert.deepEqual(cleanOpaque.warnings, [])

  // Small opaque photo warns only about low resolution.
  const smallOpaque = analyzeImageForChecks({ width: 320, height: 480, alpha: null })
  assert.deepEqual(smallOpaque.warnings.map((w) => w.id), ['low_resolution'])
})

test('subject_too_small triggers when subject spans less than 40% on both axes', () => {
  const alpha = makeAlpha(100, 100, [[40, 40, 65, 65]]) // 25% x 25%
  const report = analyzeImageForChecks({
    width: 1024,
    height: 1024,
    alpha,
    sampleWidth: 100,
    sampleHeight: 100,
  })
  assert.deepEqual(report.warnings.map((w) => w.id), ['subject_too_small'])
  assert.equal(report.warnings[0].coveragePercent, 25)

  // A tall thin object (15% wide, 75% tall) should NOT trigger subject_too_small.
  const sword = makeAlpha(100, 100, [[42, 12, 57, 87]])
  const swordReport = analyzeImageForChecks({
    width: 1024,
    height: 1024,
    alpha: sword,
    sampleWidth: 100,
    sampleHeight: 100,
  })
  assert.deepEqual(swordReport.warnings, [])
})

test('multiple_subjects detects separate islands while ignoring tiny noise specks', () => {
  // Two distinct 20x20 subjects plus a 1x2 noise speck -> 2 subjects.
  const alpha = makeAlpha(100, 100, [
    [10, 20, 30, 40],
    [60, 20, 80, 40],
    [50, 90, 51, 92], // 2-pixel speck -> ignored
  ])
  assert.equal(countSignificantSubjects(alpha, 100, 100), 2)

  const report = analyzeImageForChecks({
    width: 1024,
    height: 1024,
    alpha,
    sampleWidth: 100,
    sampleHeight: 100,
  })
  assert.deepEqual(report.warnings.map((w) => w.id), ['multiple_subjects'])
  assert.equal(report.warnings[0].subjectCount, 2)

  // Single subject with faint alpha haze <= 12 around it is still 1 subject.
  const hazy = makeAlpha(100, 100, [[20, 20, 80, 80]], 10)
  assert.equal(countSignificantSubjects(hazy, 100, 100), 1)
})

test('resolveCheckFix links each warning to the right registered tool', () => {
  const currentOps = new Set(['crop', 'remove_background', 'auto_frame'])
  assert.equal(resolveCheckFix({ id: 'low_resolution' }, currentOps), null)
  assert.deepEqual(resolveCheckFix({ id: 'subject_touches_edge' }, currentOps), {
    opId: 'auto_frame',
    mode: 'run',
    label: 'Auto-frame',
  })
  assert.deepEqual(resolveCheckFix({ id: 'subject_too_small' }, currentOps), {
    opId: 'auto_frame',
    mode: 'run',
    label: 'Auto-frame',
  })
  assert.deepEqual(resolveCheckFix({ id: 'multiple_subjects' }, currentOps), {
    opId: 'crop',
    mode: 'open',
    label: 'Crop',
  })

  // When upscale and mask_brush are registered, they are linked automatically.
  const fullOps = new Set(['crop', 'remove_background', 'auto_frame', 'upscale', 'mask_brush'])
  assert.deepEqual(resolveCheckFix({ id: 'low_resolution' }, fullOps), {
    opId: 'upscale',
    mode: 'run',
    label: 'Upscale',
  })
  assert.deepEqual(resolveCheckFix({ id: 'multiple_subjects' }, fullOps), {
    opId: 'mask_brush',
    mode: 'open',
    label: 'Mask brush',
  })
})

test('analysisSampleDimensions and extractAlphaPlane work accurately', () => {
  assert.deepEqual(analysisSampleDimensions(300, 200), { width: 300, height: 200 })
  assert.deepEqual(analysisSampleDimensions(2048, 1024), { width: 512, height: 256 })

  const rgba = new Uint8ClampedArray([10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255])
  assert.deepEqual(Array.from(extractAlphaPlane(rgba)), [0, 128, 255])
})
