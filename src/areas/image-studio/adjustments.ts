// Pure logic for basic image adjustments (rotate, flip, auto levels, brightness,
// contrast): orientation composition in D4 and Pillow-matching tone preview math.
// Kept free of React and DOM APIs so it can be unit-tested directly with node --test.

export type RotationDegrees = 0 | 90 | 180 | 270

export interface AdjustmentState {
  rotate: RotationDegrees
  flip_horizontal: boolean
  flip_vertical: boolean
  auto_levels: boolean
  brightness: number
  contrast: number
}

export const MIN_ENHANCE = 0.2
export const MAX_ENHANCE = 2.0
export const ENHANCE_STEP = 0.05
export const AUTO_LEVELS_CUTOFF = 1

export const DEFAULT_ADJUSTMENTS: AdjustmentState = {
  rotate: 0,
  flip_horizontal: false,
  flip_vertical: false,
  auto_levels: false,
  brightness: 1,
  contrast: 1,
}

/** True when the geometry state produces the exact original orientation. */
export function isIdentityGeometry(
  state: Pick<AdjustmentState, 'rotate' | 'flip_horizontal' | 'flip_vertical'>,
): boolean {
  const effectiveRotate = (state.rotate + (state.flip_horizontal && state.flip_vertical ? 180 : 0)) % 360
  const effectiveFlipped = state.flip_horizontal !== state.flip_vertical
  return effectiveRotate === 0 && !effectiveFlipped
}

/** True when any orientation or tone change differs from the original image. */
export function hasAdjustments(state: AdjustmentState): boolean {
  return (
    !isIdentityGeometry(state)
    || state.auto_levels
    || Math.abs(state.brightness - 1) > 1e-6
    || Math.abs(state.contrast - 1) > 1e-6
  )
}

/**
 * Rotate the currently visible image by 90° clockwise (delta = 90) or
 * counter-clockwise (delta = 270).
 *
 * The backend applies transforms in fixed order: `flip_vertical(flip_horizontal(rotate(img)))`.
 * Because R90 ∘ H = V ∘ R90 and R90 ∘ V = H ∘ R90 (and identically for R270),
 * rotating the current preview swaps the flip flags and adds `delta` mod 360.
 */
export function rotateBy(state: AdjustmentState, delta: 90 | 270): AdjustmentState {
  return {
    ...state,
    rotate: ((state.rotate + delta) % 360) as RotationDegrees,
    flip_horizontal: state.flip_vertical,
    flip_vertical: state.flip_horizontal,
  }
}

/** Flip the currently visible image left-to-right. */
export function toggleFlipHorizontal(state: AdjustmentState): AdjustmentState {
  return { ...state, flip_horizontal: !state.flip_horizontal }
}

/** Flip the currently visible image top-to-bottom. */
export function toggleFlipVertical(state: AdjustmentState): AdjustmentState {
  return { ...state, flip_vertical: !state.flip_vertical }
}

/** Output pixel dimensions after applying `rotate`. */
export function adjustedDimensions(
  width: number,
  height: number,
  rotate: RotationDegrees,
): { width: number; height: number } {
  return rotate === 90 || rotate === 270 ? { width: height, height: width } : { width, height }
}

/** Clamp an enhancement slider value to [MIN_ENHANCE, MAX_ENHANCE]. */
export function clampEnhance(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(MAX_ENHANCE, Math.max(MIN_ENHANCE, Math.round(value * 100) / 100))
}

/** Format an enhancement factor (1.0 -> "100%") for display. */
export function formatEnhancePercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

/**
 * Preview buffer dimensions capped to `maxSide` so live slider dragging stays
 * responsive even on multi-megapixel photos.
 */
export function previewDimensions(
  width: number,
  height: number,
  maxSide = 960,
): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (longest <= maxSide || longest <= 0) return { width, height }
  const scale = maxSide / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function clampByte(value: number): number {
  if (value <= 0) return 0
  if (value >= 255) return 255
  return Math.round(value)
}

/** Pillow RGB -> L luminance approximation (BT.601). */
function luminance(r: number, g: number, b: number): number {
  return Math.min(255, Math.max(0, Math.round((r * 299 + g * 587 + b * 114) / 1000)))
}

/**
 * Build a 256-entry auto-levels LUT matching Pillow's
 * `ImageOps.autocontrast(rgb, cutoff=1, mask=visible, preserve_tone=True)`.
 * Returns null when the image has no stretchable visible range (e.g. uniform or empty).
 */
export function buildAutoLevelsLut(rgba: Uint8ClampedArray, cutoff = AUTO_LEVELS_CUTOFF): Uint8Array | null {
  const hist = new Uint32Array(256)
  let visibleCount = 0
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue
    hist[luminance(rgba[i], rgba[i + 1], rgba[i + 2])] += 1
    visibleCount += 1
  }
  if (visibleCount === 0) return null

  if (cutoff > 0) {
    let lowCut = Math.floor((visibleCount * cutoff) / 100)
    for (let lo = 0; lo < 256 && lowCut > 0; lo += 1) {
      if (lowCut > hist[lo]) {
        lowCut -= hist[lo]
        hist[lo] = 0
      } else {
        hist[lo] -= lowCut
        lowCut = 0
      }
    }
    let highCut = Math.floor((visibleCount * cutoff) / 100)
    for (let hi = 255; hi >= 0 && highCut > 0; hi -= 1) {
      if (highCut > hist[hi]) {
        highCut -= hist[hi]
        hist[hi] = 0
      } else {
        hist[hi] -= highCut
        highCut = 0
      }
    }
  }

  let lo = 0
  while (lo < 256 && hist[lo] === 0) lo += 1
  let hi = 255
  while (hi >= 0 && hist[hi] === 0) hi -= 1
  if (hi <= lo) return null

  const lut = new Uint8Array(256)
  const scale = 255 / (hi - lo)
  const offset = -lo * scale
  for (let i = 0; i < 256; i += 1) {
    const mapped = Math.trunc(i * scale + offset)
    lut[i] = mapped < 0 ? 0 : mapped > 255 ? 255 : mapped
  }
  return lut
}

/**
 * Apply auto levels, brightness and contrast to RGBA pixel data for live preview,
 * matching the backend Pillow pipeline (auto levels -> brightness -> contrast)
 * while leaving the alpha channel untouched.
 */
export function applyToneToRgba(
  source: Uint8ClampedArray,
  options: Pick<AdjustmentState, 'auto_levels' | 'brightness' | 'contrast'>,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(source)
  const doBrightness = Math.abs(options.brightness - 1) > 1e-6
  const doContrast = Math.abs(options.contrast - 1) > 1e-6
  if (!options.auto_levels && !doBrightness && !doContrast) return out

  if (options.auto_levels) {
    const lut = buildAutoLevelsLut(out)
    if (lut) {
      for (let i = 0; i < out.length; i += 4) {
        out[i] = lut[out[i]]
        out[i + 1] = lut[out[i + 1]]
        out[i + 2] = lut[out[i + 2]]
      }
    }
  }

  if (doBrightness) {
    const factor = options.brightness
    for (let i = 0; i < out.length; i += 4) {
      out[i] = clampByte(out[i] * factor)
      out[i + 1] = clampByte(out[i + 1] * factor)
      out[i + 2] = clampByte(out[i + 2] * factor)
    }
  }

  if (doContrast) {
    const pixelCount = out.length / 4
    if (pixelCount > 0) {
      let lumSum = 0
      for (let i = 0; i < out.length; i += 4) {
        lumSum += luminance(out[i], out[i + 1], out[i + 2])
      }
      const mean = Math.floor(lumSum / pixelCount + 0.5)
      const factor = options.contrast
      for (let i = 0; i < out.length; i += 4) {
        out[i] = clampByte(mean + (out[i] - mean) * factor)
        out[i + 1] = clampByte(mean + (out[i + 1] - mean) * factor)
        out[i + 2] = clampByte(mean + (out[i + 2] - mean) * factor)
      }
    }
  }

  return out
}
