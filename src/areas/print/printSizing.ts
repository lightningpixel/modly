// Pure logic behind the Print page's "Size for print" controls: uniform target
// sizing in mm (longest side or X/Y/Z axis), live bounding-box preview, and
// fit-to-plate calculation. Kept free of React and three.js so node --test can
// load it directly.

import { formatMm, type BuildVolume } from './printBed'

/** Matches api/services/mesh_ops/transforms.py DIMENSION_AXES + "longest". */
export type PrintSizeAxis = 'longest' | 'x' | 'y' | 'z'

export interface AxisOption {
  id: PrintSizeAxis
  label: string
}

export const PRINT_SIZE_AXES: readonly AxisOption[] = [
  { id: 'longest', label: 'Longest side' },
  { id: 'y', label: 'Height (Y)' },
  { id: 'x', label: 'Width (X)' },
  { id: 'z', label: 'Depth (Z)' },
]

export const MIN_PRINT_SIZE_MM = 1
export const MAX_PRINT_SIZE_MM = 2000

/** Tolerance (mm) under which an already-calibrated model is treated as unchanged. */
const SIZE_UNCHANGED_EPS_MM = 0.05

/** Current extent (mm) of `size` along the selected axis. */
export function axisExtentMm(size: BuildVolume, axis: PrintSizeAxis): number {
  switch (axis) {
    case 'x': return size.width
    case 'y': return size.height
    case 'z': return size.depth
    case 'longest': return Math.max(size.width, size.depth, size.height)
  }
}

/** Clamp a typed target size (mm) to valid printable bounds, or null if non-positive/invalid. */
export function sanitizeTargetMm(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null
  const clamped = Math.min(MAX_PRINT_SIZE_MM, Math.max(MIN_PRINT_SIZE_MM, value))
  return Math.round(clamped * 100) / 100
}

/** Uniform scale factor that turns `axis` of `size` into `targetMm`, or null if invalid. */
export function uniformScaleFactor(
  size: BuildVolume,
  axis: PrintSizeAxis,
  targetMm: number,
): number | null {
  const cleanTarget = sanitizeTargetMm(targetMm)
  if (cleanTarget === null) return null
  const current = axisExtentMm(size, axis)
  if (!Number.isFinite(current) || current <= 1e-9) return null
  return cleanTarget / current
}

/** Uniformly scaled bounding-box dimensions (mm) for a live preview before Apply. */
export function previewScaledVolume(
  size: BuildVolume,
  axis: PrintSizeAxis,
  targetMm: number,
): BuildVolume | null {
  const factor = uniformScaleFactor(size, axis, targetMm)
  if (factor === null) return null
  return {
    width: size.width * factor,
    depth: size.depth * factor,
    height: size.height * factor,
  }
}

/** Parameters sent to POST /optimize/op/set_real_scale so the export matches `targetMm` in the slicer. */
export function setRealScaleParams(
  axis: PrintSizeAxis,
  targetMm: number,
): { size: number; unit: 'mm'; dimension: PrintSizeAxis } | null {
  const size = sanitizeTargetMm(targetMm)
  if (size === null) return null
  return { size, unit: 'mm', dimension: axis }
}

/**
 * Whether applying `targetMm` on `axis` would be a no-op.
 * Uncalibrated (provisional) models are never treated as unchanged: confirming
 * their current number still writes the real-scale declaration so exports match.
 */
export function isTargetSizeUnchanged(
  current: BuildVolume,
  axis: PrintSizeAxis,
  targetMm: number,
  calibrated: boolean,
): boolean {
  if (!calibrated) return false
  const cleanTarget = sanitizeTargetMm(targetMm)
  if (cleanTarget === null) return true
  return Math.abs(axisExtentMm(current, axis) - cleanTarget) <= SIZE_UNCHANGED_EPS_MM
}

export interface FitToPlatePlan {
  /** Axis that hits the printer build-volume boundary first. */
  axis: 'x' | 'y' | 'z'
  /** Target size in millimetres along `axis`. */
  sizeMm: number
  /** Uniform scale multiplier applied to the model. */
  scale: number
  /** Resulting bounding box in millimetres (guaranteed to fit `volume`). */
  resultSize: BuildVolume
}

/**
 * Largest uniform scale that fits `model` inside `volume` (with optional plate
 * `marginMm` kept free on each side, default 0). Returns null for degenerate sizes.
 */
export function fitToPlatePlan(
  model: BuildVolume,
  volume: BuildVolume,
  marginMm = 0,
): FitToPlatePlan | null {
  const margin = Number.isFinite(marginMm) && marginMm > 0 ? marginMm : 0
  const maxWidth = volume.width - margin * 2
  const maxDepth = volume.depth - margin * 2
  const maxHeight = volume.height - margin
  if (
    model.width <= 1e-9 || model.depth <= 1e-9 || model.height <= 1e-9 ||
    maxWidth <= 0 || maxDepth <= 0 || maxHeight <= 0
  ) {
    return null
  }

  const candidates: { axis: 'x' | 'y' | 'z'; sizeMm: number; scale: number }[] = [
    { axis: 'x', sizeMm: maxWidth, scale: maxWidth / model.width },
    { axis: 'z', sizeMm: maxDepth, scale: maxDepth / model.depth },
    { axis: 'y', sizeMm: maxHeight, scale: maxHeight / model.height },
  ]
  candidates.sort((a, b) => a.scale - b.scale)
  const limiting = candidates[0]
  const sizeMm = Math.round(limiting.sizeMm * 100) / 100
  const scale = sizeMm / axisExtentMm(model, limiting.axis)

  return {
    axis: limiting.axis,
    sizeMm,
    scale,
    resultSize: {
      width: model.width * scale,
      depth: model.depth * scale,
      height: model.height * scale,
    },
  }
}

/** Editable string representation of a mm value for the target input field. */
export function formatEditableMm(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  return formatMm(value)
}
