// Pure logic behind the Image Studio's mask brush tool: brush falloff, dab &
// stroke stamping onto a 1-byte-per-pixel grayscale mask, undo/redo history,
// composite preview rendering, and coordinate mapping. Kept free of React and
// DOM types so node --test can load it directly.

export type MaskBrushMode = 'keep' | 'erase'

export interface MaskBrushSettings {
  mode: MaskBrushMode
  /** Brush diameter in image pixels. */
  size: number
  /** Feathering percentage: 0 = hard circle, 100 = full cosine falloff from centre. */
  softness: number
}

export interface MaskBuffer {
  width: number
  height: number
  /** Row-major 8-bit grayscale mask (0 = erased, 255 = kept). */
  data: Uint8ClampedArray
}

export interface ImageBox {
  left: number
  top: number
  scale: number
}

export interface Point2D {
  x: number
  y: number
}

/** Minimal entry shape needed to find the original unmasked image in history. */
export interface MaskSourceEntry {
  id: string
  op?: string
  sourceId?: string
  maskPath?: string
}

export const MIN_BRUSH_SIZE = 4
export const MAX_BRUSH_SIZE = 200
export const DEFAULT_BRUSH_SIZE = 36

export const MIN_SOFTNESS = 0
export const MAX_SOFTNESS = 100
export const DEFAULT_SOFTNESS = 30

export const MAX_MASK_UNDO = 30

/** Ops that produce a masked cutout from an original image of the same size. */
const MASK_DERIVED_OPS = new Set(['remove_background', 'edit_mask'])

export function clampBrushSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_BRUSH_SIZE
  return Math.round(Math.min(MAX_BRUSH_SIZE, Math.max(MIN_BRUSH_SIZE, size)))
}

export function clampSoftness(softness: number): number {
  if (!Number.isFinite(softness)) return DEFAULT_SOFTNESS
  return Math.round(Math.min(MAX_SOFTNESS, Math.max(MIN_SOFTNESS, softness)))
}

/**
 * Radial brush strength in [0, 1] at `distance` from the dab centre.
 * Uses a smooth cosine taper across the feathered outer ring so slow strokes
 * keep soft edges without banding.
 */
export function brushFalloff(distance: number, radius: number, softness: number): number {
  if (radius <= 0 || distance >= radius) return 0
  const s = clampSoftness(softness) / 100
  const inner = radius * (1 - s)
  if (distance <= inner) return 1
  const span = radius - inner
  if (span <= 0) return 1
  const t = (distance - inner) / span
  return 0.5 * (1 + Math.cos(Math.PI * t))
}

/**
 * Stamp one circular dab centred at `(cx, cy)` in image pixels onto `buffer`.
 * Returns true if at least one mask pixel changed.
 */
export function stampDab(
  buffer: MaskBuffer,
  cx: number,
  cy: number,
  settings: MaskBrushSettings,
): boolean {
  const { width, height, data } = buffer
  const radius = clampBrushSize(settings.size) / 2
  const softness = clampSoftness(settings.softness)
  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(width - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(height - 1, Math.ceil(cy + radius))
  if (x0 > x1 || y0 > y1) return false

  let changed = false
  const keep = settings.mode === 'keep'

  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - cy
    const row = y * width
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx
      const dist = Math.hypot(dx, dy)
      const w = brushFalloff(dist, radius, softness)
      if (w <= 0) continue

      const idx = row + x
      const prev = data[idx]
      const next = keep
        ? Math.max(prev, Math.round(255 * w))
        : Math.min(prev, Math.round(255 * (1 - w)))
      if (next !== prev) {
        data[idx] = next
        changed = true
      }
    }
  }
  return changed
}

/**
 * Stamp a continuous brush stroke segment from `from` to `to` in image pixels,
 * spacing dabs by ~20% of the brush diameter so fast pointer drags leave no gaps.
 */
export function stampStrokeSegment(
  buffer: MaskBuffer,
  from: Point2D,
  to: Point2D,
  settings: MaskBrushSettings,
): boolean {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy)
  const step = Math.max(1, clampBrushSize(settings.size) * 0.2)
  const steps = Math.max(1, Math.ceil(dist / step))

  let changed = false
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    if (stampDab(buffer, from.x + dx * t, from.y + dy * t, settings)) {
      changed = true
    }
  }
  return changed
}

// ─── Undo / redo history ─────────────────────────────────────────────────────

export interface MaskHistory {
  /** Snapshot copies, oldest first. Index 0 is the oldest kept state. */
  snapshots: Uint8ClampedArray[]
  /** Index of the active mask state inside `snapshots`. */
  index: number
  /** Snapshot captured when the tool opened, for Reset and dirty detection. */
  initial: Uint8ClampedArray
}

export function createMaskHistory(initial: Uint8ClampedArray): MaskHistory {
  const copy = new Uint8ClampedArray(initial)
  return { snapshots: [copy], index: 0, initial: copy }
}

export function currentMask(history: MaskHistory): Uint8ClampedArray {
  return history.snapshots[history.index]
}

export function canUndoMask(history: MaskHistory): boolean {
  return history.index > 0
}

export function canRedoMask(history: MaskHistory): boolean {
  return history.index < history.snapshots.length - 1
}

export function masksEqual(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** True when the active mask differs from the mask the tool opened with. */
export function isMaskDirty(history: MaskHistory): boolean {
  return !masksEqual(currentMask(history), history.initial)
}

/** Push a completed stroke snapshot, discarding any redo branch and capping depth. */
export function pushMaskSnapshot(
  history: MaskHistory,
  next: Uint8ClampedArray,
  limit = MAX_MASK_UNDO,
): MaskHistory {
  if (masksEqual(currentMask(history), next)) return history
  const copy = new Uint8ClampedArray(next)
  const kept = [...history.snapshots.slice(0, history.index + 1), copy].slice(-(limit + 1))
  return { ...history, snapshots: kept, index: kept.length - 1 }
}

export function undoMask(history: MaskHistory): MaskHistory {
  return canUndoMask(history) ? { ...history, index: history.index - 1 } : history
}

export function redoMask(history: MaskHistory): MaskHistory {
  return canRedoMask(history) ? { ...history, index: history.index + 1 } : history
}

export function resetMaskHistory(history: MaskHistory): MaskHistory {
  if (!isMaskDirty(history)) return history
  return pushMaskSnapshot(history, history.initial)
}

// ─── Composite preview ───────────────────────────────────────────────────────

/**
 * Composite the original RGBA pixels with the grayscale mask into `out`.
 *
 * - `showOverlay = false`: writes the exact cutout RGBA (`out.a = mask`).
 * - `showOverlay = true`: keeps full RGB on kept pixels and paints erased areas
 *   with a translucent red tint over the original pixels so missing subject
 *   parts remain clearly visible while painting in "keep" mode.
 */
export function renderCompositeRgba(
  originalRgba: Uint8ClampedArray,
  mask: Uint8ClampedArray,
  out: Uint8ClampedArray,
  showOverlay: boolean,
): void {
  const count = mask.length
  if (!showOverlay) {
    for (let i = 0; i < count; i++) {
      const p = i * 4
      out[p] = originalRgba[p]
      out[p + 1] = originalRgba[p + 1]
      out[p + 2] = originalRgba[p + 2]
      out[p + 3] = mask[i]
    }
    return
  }

  // Erased pixels blend toward a muted rose tint (#e11d48) at 55% strength so
  // the hidden original image stays readable underneath without hiding edges.
  for (let i = 0; i < count; i++) {
    const p = i * 4
    const keep = mask[i] / 255
    const tint = (1 - keep) * 0.55
    const base = 1 - tint
    out[p] = Math.round(originalRgba[p] * base + 225 * tint)
    out[p + 1] = Math.round(originalRgba[p + 1] * base + 29 * tint)
    out[p + 2] = Math.round(originalRgba[p + 2] * base + 72 * tint)
    out[p + 3] = 255
  }
}

// ─── Layout & source resolution ──────────────────────────────────────────────

/** Where an `object-contain` image sits inside its container. */
export function computeImageBox(
  container: { width: number; height: number },
  image: { width: number; height: number },
): ImageBox | null {
  if (container.width <= 0 || container.height <= 0 || image.width <= 0 || image.height <= 0) {
    return null
  }
  const scale = Math.min(container.width / image.width, container.height / image.height)
  return {
    left: (container.width - image.width * scale) / 2,
    top: (container.height - image.height * scale) / 2,
    scale,
  }
}

/** Map a pointer client coordinate into image-pixel coordinates. */
export function screenToImage(
  clientX: number,
  clientY: number,
  containerRect: { left: number; top: number },
  box: ImageBox,
): Point2D {
  return {
    x: (clientX - containerRect.left - box.left) / box.scale,
    y: (clientY - containerRect.top - box.top) / box.scale,
  }
}

/** On-screen diameter (in CSS px) of the brush cursor ring. */
export function cursorDiameterPx(brushSize: number, scale: number): number {
  return Math.max(4, clampBrushSize(brushSize) * scale)
}

/**
 * Resolve the untouched original entry whose RGB pixels should be masked,
 * walking back through chained `remove_background` / `edit_mask` entries so
 * painting "keep" always restores full original pixels.
 */
export function resolveMaskOriginal<T extends MaskSourceEntry>(
  entries: readonly T[],
  selected: T,
): T {
  const visited = new Set<string>([selected.id])
  let current: T = selected
  while (current.op && MASK_DERIVED_OPS.has(current.op) && current.sourceId) {
    if (visited.has(current.sourceId)) break
    const parent = entries.find((entry) => entry.id === current.sourceId)
    if (!parent) break
    visited.add(parent.id)
    current = parent
  }
  return current
}
