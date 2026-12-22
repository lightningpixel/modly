// Pure image-quality diagnostics for Image Studio: detects common issues that
// hurt 3D mesh generation and maps each warning to the tool that fixes it.
// Kept free of React and DOM APIs so it can be unit-tested with node --test.

/** Minimum recommended shortest side in pixels (matches auto-frame's smallest preset). */
export const MIN_RECOMMENDED_RESOLUTION = 512

/** Alpha at or below this is treated as background, matching api/services/image_ops/framing.py. */
export const SUBJECT_ALPHA_THRESHOLD = 12

/** Warn when the subject's longer bounding-box span is below this fraction of the frame. */
export const MIN_SUBJECT_SPAN_RATIO = 0.4

/** Minimum size of a connected foreground region to count as a distinct subject. */
export const MIN_COMPONENT_FOREGROUND_SHARE = 0.02
export const MIN_COMPONENT_FRAME_SHARE = 0.0025

/** Maximum side length used when sampling pixels onto an offscreen canvas. */
export const ANALYSIS_MAX_SIDE = 512

export type ImageCheckId =
  | 'low_resolution'
  | 'subject_touches_edge'
  | 'subject_too_small'
  | 'multiple_subjects'

export type FrameEdge = 'left' | 'top' | 'right' | 'bottom'

export interface ImageCheckWarning {
  id: ImageCheckId
  title: string
  detail: string
  edges?: FrameEdge[]
  coveragePercent?: number
  subjectCount?: number
}

export interface ImageCheckFix {
  /** Backend image op id that resolves or helps fix this warning. */
  opId: string
  /** 'run' applies the op immediately with defaults; 'open' opens the interactive tool. */
  mode: 'run' | 'open'
  label: string
}

export interface ImageAnalysisInput {
  /** Original pixel dimensions of the image. */
  width: number
  height: number
  /**
   * Alpha channel values (0..255) in row-major order (length = sampleWidth * sampleHeight),
   * or null when the image has no alpha channel.
   */
  alpha: Uint8Array | null
  sampleWidth?: number
  sampleHeight?: number
}

export interface ImageAnalysisReport {
  hasTransparency: boolean
  warnings: ImageCheckWarning[]
}

/** Downsampled canvas dimensions for fast pixel analysis, preserving aspect ratio. */
export function analysisSampleDimensions(
  width: number,
  height: number,
  maxSide = ANALYSIS_MAX_SIDE,
): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (longest <= 0) return { width: 0, height: 0 }
  if (longest <= maxSide) return { width, height }
  const scale = maxSide / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/** Extract the alpha plane (one byte per pixel) from an RGBA ImageData buffer. */
export function extractAlphaPlane(rgba: Uint8ClampedArray): Uint8Array {
  const pixels = rgba.length >>> 2
  const alpha = new Uint8Array(pixels)
  for (let i = 0; i < pixels; i += 1) {
    alpha[i] = rgba[(i << 2) + 3]
  }
  return alpha
}

function formatEdges(edges: readonly FrameEdge[]): string {
  if (edges.length >= 4) return 'all edges'
  if (edges.length === 1) return `${edges[0]} edge`
  if (edges.length === 2) return `${edges[0]} and ${edges[1]} edges`
  return `${edges[0]}, ${edges[1]} and ${edges[2]} edges`
}

/**
 * Count significant 8-connected foreground components in `alpha` (> threshold),
 * filtering out tiny stray specks. Uses an explicit typed stack to stay safe on
 * large images without recursion.
 */
export function countSignificantSubjects(
  alpha: Uint8Array,
  width: number,
  height: number,
  threshold = SUBJECT_ALPHA_THRESHOLD,
): number {
  const total = width * height
  if (total <= 0 || alpha.length < total) return 0

  let foregroundPixels = 0
  for (let i = 0; i < total; i += 1) {
    if (alpha[i] > threshold) foregroundPixels += 1
  }
  if (foregroundPixels === 0) return 0

  const minPixels = Math.max(
    4,
    Math.round(foregroundPixels * MIN_COMPONENT_FOREGROUND_SHARE),
    Math.round(total * MIN_COMPONENT_FRAME_SHARE),
  )

  const visited = new Uint8Array(total)
  const stack = new Int32Array(foregroundPixels)
  let significant = 0

  for (let start = 0; start < total; start += 1) {
    if (visited[start] || alpha[start] <= threshold) continue

    let top = 0
    stack[top++] = start
    visited[start] = 1
    let area = 0

    while (top > 0) {
      const idx = stack[--top]
      area += 1
      const x = idx % width
      const y = (idx - x) / width

      const yMin = y > 0 ? y - 1 : 0
      const yMax = y + 1 < height ? y + 1 : height - 1
      const xMin = x > 0 ? x - 1 : 0
      const xMax = x + 1 < width ? x + 1 : width - 1

      for (let ny = yMin; ny <= yMax; ny += 1) {
        const rowOffset = ny * width
        for (let nx = xMin; nx <= xMax; nx += 1) {
          const nIdx = rowOffset + nx
          if (!visited[nIdx] && alpha[nIdx] > threshold) {
            visited[nIdx] = 1
            stack[top++] = nIdx
          }
        }
      }
    }

    if (area >= minPixels) significant += 1
  }

  return significant
}

/** Run all Image Studio quality checks on an image's size and optional alpha mask. */
export function analyzeImageForChecks(input: ImageAnalysisInput): ImageAnalysisReport {
  const warnings: ImageCheckWarning[] = []
  const { width, height, alpha } = input

  if (width > 0 && height > 0 && Math.min(width, height) < MIN_RECOMMENDED_RESOLUTION) {
    warnings.push({
      id: 'low_resolution',
      title: `Low resolution (${width} × ${height} px)`,
      detail: `Images below ${MIN_RECOMMENDED_RESOLUTION} px can lose fine geometry detail.`,
    })
  }

  const sw = input.sampleWidth ?? width
  const sh = input.sampleHeight ?? height
  if (!alpha || sw <= 0 || sh <= 0 || alpha.length < sw * sh) {
    return { hasTransparency: false, warnings }
  }

  let hasBackground = false
  let minX = sw
  let minY = sh
  let maxX = -1
  let maxY = -1

  for (let y = 0; y < sh; y += 1) {
    const rowOffset = y * sw
    for (let x = 0; x < sw; x += 1) {
      const a = alpha[rowOffset + x]
      if (a <= SUBJECT_ALPHA_THRESHOLD) {
        hasBackground = true
      } else {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  // Opaque images (e.g. JPEG or an RGBA screenshot with alpha == 255 everywhere)
  // have no subject mask yet, so mask-based checks do not apply.
  const hasSubject = maxX >= minX && maxY >= minY
  if (!hasBackground || !hasSubject) {
    return { hasTransparency: hasBackground, warnings }
  }

  const edges: FrameEdge[] = []
  if (minX === 0) edges.push('left')
  if (minY === 0) edges.push('top')
  if (maxX === sw - 1) edges.push('right')
  if (maxY === sh - 1) edges.push('bottom')
  if (edges.length > 0) {
    warnings.push({
      id: 'subject_touches_edge',
      title: `Subject touches the ${formatEdges(edges)}`,
      detail: 'A subject touching or cut off at the frame edge can distort the generated mesh.',
      edges,
    })
  }

  const spanRatio = Math.max((maxX - minX + 1) / sw, (maxY - minY + 1) / sh)
  if (spanRatio < MIN_SUBJECT_SPAN_RATIO) {
    const coveragePercent = Math.max(1, Math.round(spanRatio * 100))
    warnings.push({
      id: 'subject_too_small',
      title: `Subject is small in the frame (${coveragePercent}%)`,
      detail: 'Framing the subject closer gives the 3D generator more detail to work with.',
      coveragePercent,
    })
  }

  const subjectCount = countSignificantSubjects(alpha, sw, sh)
  if (subjectCount >= 2) {
    warnings.push({
      id: 'multiple_subjects',
      title: `${subjectCount} separate subjects in the mask`,
      detail: 'Isolate one subject so separate objects do not fuse or float in 3D.',
      subjectCount,
    })
  }

  return { hasTransparency: true, warnings }
}

/**
 * Resolve a warning to the best available one-click fix tool from the backend's
 * registered image ops, or null when no matching fix op is currently available.
 */
export function resolveCheckFix(
  warning: Pick<ImageCheckWarning, 'id'>,
  availableOpIds: ReadonlySet<string>,
): ImageCheckFix | null {
  switch (warning.id) {
    case 'low_resolution':
      if (availableOpIds.has('upscale')) {
        return { opId: 'upscale', mode: 'run', label: 'Upscale' }
      }
      return null
    case 'subject_touches_edge':
      if (availableOpIds.has('auto_frame')) {
        return { opId: 'auto_frame', mode: 'run', label: 'Auto-frame' }
      }
      return null
    case 'subject_too_small':
      if (availableOpIds.has('auto_frame')) {
        return { opId: 'auto_frame', mode: 'run', label: 'Auto-frame' }
      }
      if (availableOpIds.has('crop')) {
        return { opId: 'crop', mode: 'open', label: 'Crop' }
      }
      return null
    case 'multiple_subjects':
      if (availableOpIds.has('mask_brush')) {
        return { opId: 'mask_brush', mode: 'open', label: 'Mask brush' }
      }
      if (availableOpIds.has('edit_mask')) {
        return { opId: 'edit_mask', mode: 'open', label: 'Edit mask' }
      }
      if (availableOpIds.has('crop')) {
        return { opId: 'crop', mode: 'open', label: 'Crop' }
      }
      return null
  }
}
