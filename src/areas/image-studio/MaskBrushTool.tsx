import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, MutableRefObject, PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { StudioImage } from './imageStudioStore'
import { isInteractive, isTextField } from './imageOps'
import {
  DEFAULT_BRUSH_SIZE,
  DEFAULT_SOFTNESS,
  MAX_BRUSH_SIZE,
  MAX_SOFTNESS,
  MIN_BRUSH_SIZE,
  MIN_SOFTNESS,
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
  screenToImage,
  stampDab,
  stampStrokeSegment,
  undoMask,
  type MaskBrushMode,
  type MaskHistory,
  type Point2D,
} from './maskBrush'

// Interactive mask brush tool: paints "keep" (restore original pixels) and
// "erase" (hide background) strokes onto a grayscale mask over the image, with
// adjustable size, softness, overlay preview, and stroke-level undo/redo.

interface MaskBrushToolProps {
  /** Untouched original image whose RGB pixels are restored in "keep" mode. */
  original: StudioImage
  /** Selected entry: supplies the starting mask (maskPath or alpha channel). */
  selected: StudioImage
  optionsSlot: HTMLElement | null
  overlaySlot: HTMLElement | null
  running: boolean
  busy: boolean
  /** Sends the edited mask PNG data URL to the backend; true when added to history. */
  onApply: (maskBase64: string) => Promise<boolean>
  onCancel: () => void
}

interface LoadedMaskSession {
  width: number
  height: number
  originalRgba: Uint8ClampedArray
}

interface StrokeState {
  pointerId: number
  last: Point2D
  changed: boolean
}

const CHECKERBOARD: CSSProperties = {
  backgroundColor: '#18181b',
  backgroundImage: 'repeating-conic-gradient(#27272a 0% 25%, transparent 0% 50%)',
  backgroundSize: '20px 20px',
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not load image for mask editing.'))
    img.src = src
  })
}

function extractImageRgba(img: HTMLImageElement, width: number, height: number): Uint8ClampedArray {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable.')
  ctx.drawImage(img, 0, 0, width, height)
  return ctx.getImageData(0, 0, width, height).data
}

function encodeMaskPngDataUrl(mask: Uint8ClampedArray, width: number, height: number): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context unavailable.')
  const out = ctx.createImageData(width, height)
  const pixels = out.data
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i]
    const p = i * 4
    pixels[p] = v
    pixels[p + 1] = v
    pixels[p + 2] = v
    pixels[p + 3] = 255
  }
  ctx.putImageData(out, 0, 0)
  return canvas.toDataURL('image/png')
}

function useElementSize(element: HTMLElement | null): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    if (!element) return
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  return size
}

export default function MaskBrushTool({
  original,
  selected,
  optionsSlot,
  overlaySlot,
  running,
  busy,
  onApply,
  onCancel,
}: MaskBrushToolProps): JSX.Element {
  const [mode, setMode] = useState<MaskBrushMode>('keep')
  const [size, setSize] = useState<number>(DEFAULT_BRUSH_SIZE)
  const [softness, setSoftness] = useState<number>(DEFAULT_SOFTNESS)
  const [showOverlay, setShowOverlay] = useState<boolean>(true)
  const [session, setSession] = useState<LoadedMaskSession | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [history, setHistory] = useState<MaskHistory | null>(null)

  const workMaskRef = useRef<Uint8ClampedArray | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const compositeBufRef = useRef<ImageData | null>(null)

  // Load original RGB pixels and starting mask (selected.maskPath if available,
  // otherwise selected's alpha channel).
  useEffect(() => {
    let cancelled = false
    setSession(null)
    setHistory(null)
    setLoadError(null)
    workMaskRef.current = null
    compositeBufRef.current = null

    async function load() {
      const origImg = await loadHtmlImage(original.previewUrl)
      if (cancelled) return
      const width = origImg.naturalWidth
      const height = origImg.naturalHeight
      if (width <= 0 || height <= 0) throw new Error('Image has empty dimensions.')

      const originalRgba = extractImageRgba(origImg, width, height)
      const initialMask = new Uint8ClampedArray(width * height)

      if (selected.maskPath) {
        const base64 = await window.electron.fs.readFileBase64(selected.maskPath)
        if (cancelled) return
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }))
        try {
          const maskImg = await loadHtmlImage(url)
          if (cancelled) return
          const maskRgba = extractImageRgba(maskImg, width, height)
          for (let i = 0; i < initialMask.length; i++) {
            initialMask[i] = maskRgba[i * 4]
          }
        } finally {
          URL.revokeObjectURL(url)
        }
      } else if (selected.id !== original.id) {
        const selImg = await loadHtmlImage(selected.previewUrl)
        if (cancelled) return
        const selRgba = extractImageRgba(selImg, width, height)
        for (let i = 0; i < initialMask.length; i++) {
          initialMask[i] = selRgba[i * 4 + 3]
        }
      } else {
        for (let i = 0; i < initialMask.length; i++) {
          initialMask[i] = originalRgba[i * 4 + 3]
        }
      }

      if (cancelled) return
      workMaskRef.current = new Uint8ClampedArray(initialMask)
      setSession({ width, height, originalRgba })
      setHistory(createMaskHistory(initialMask))
    }

    load().catch((err) => {
      if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Could not load the mask.')
    })
    return () => { cancelled = true }
  }, [original.id, original.previewUrl, selected.id, selected.previewUrl, selected.maskPath])

  const redraw = useCallback((mask: Uint8ClampedArray | null, overlay: boolean) => {
    const canvas = canvasRef.current
    if (!canvas || !session || !mask) return
    if (canvas.width !== session.width || canvas.height !== session.height) {
      canvas.width = session.width
      canvas.height = session.height
      compositeBufRef.current = null
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (!compositeBufRef.current) {
      compositeBufRef.current = ctx.createImageData(session.width, session.height)
    }
    renderCompositeRgba(session.originalRgba, mask, compositeBufRef.current.data, overlay)
    ctx.putImageData(compositeBufRef.current, 0, 0)
  }, [session])

  // Sync working mask and canvas whenever history (load/undo/redo/reset), overlay, or slot changes.
  useEffect(() => {
    if (!history) return
    const active = new Uint8ClampedArray(currentMask(history))
    workMaskRef.current = active
    redraw(active, showOverlay)
  }, [history, showOverlay, redraw, overlaySlot])

  const dirty = history !== null && isMaskDirty(history)
  const canUndo = history !== null && canUndoMask(history)
  const canRedo = history !== null && canRedoMask(history)
  const canApply = session !== null && history !== null && dirty && !busy

  const undo = useCallback(() => {
    if (running) return
    setHistory((h) => (h ? undoMask(h) : h))
  }, [running])

  const redo = useCallback(() => {
    if (running) return
    setHistory((h) => (h ? redoMask(h) : h))
  }, [running])

  const reset = useCallback(() => {
    if (running) return
    setHistory((h) => (h ? resetMaskHistory(h) : h))
  }, [running])

  const apply = useCallback(() => {
    if (!canApply || !session || !history) return
    const dataUrl = encodeMaskPngDataUrl(currentMask(history), session.width, session.height)
    void onApply(dataUrl)
  }, [canApply, session, history, onApply])

  const commitStroke = useCallback(() => {
    const mask = workMaskRef.current
    if (!mask) return
    setHistory((h) => (h ? pushMaskSnapshot(h, mask) : h))
  }, [])

  // Keyboard shortcuts: Esc cancels, Enter applies, Ctrl/Cmd+Z undo/redo, [ ] resize, X flip mode.
  const keysRef = useRef({ apply, onCancel, undo, redo })
  keysRef.current = { apply, onCancel, undo, redo }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape' && !isTextField(event.target)) {
        event.preventDefault()
        keysRef.current.onCancel()
        return
      }
      if (event.key === 'Enter' && !event.repeat && !isInteractive(event.target)) {
        event.preventDefault()
        keysRef.current.apply()
        return
      }
      if (isTextField(event.target)) return
      const mod = event.ctrlKey || event.metaKey
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) keysRef.current.redo()
        else keysRef.current.undo()
      } else if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        keysRef.current.redo()
      } else if (!mod && event.key === '[') {
        event.preventDefault()
        setSize((s) => clampBrushSize(s - 8))
      } else if (!mod && event.key === ']') {
        event.preventDefault()
        setSize((s) => clampBrushSize(s + 8))
      } else if (!mod && event.key.toLowerCase() === 'x') {
        event.preventDefault()
        setMode((m) => (m === 'keep' ? 'erase' : 'keep'))
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  return (
    <>
      {overlaySlot && createPortal(
        <MaskBrushOverlay
          session={session}
          loadError={loadError}
          canvasRef={canvasRef}
          workMaskRef={workMaskRef}
          mode={mode}
          size={size}
          softness={softness}
          showOverlay={showOverlay}
          locked={running}
          onRedraw={redraw}
          onStrokeCommit={commitStroke}
        />,
        overlaySlot,
      )}
      {optionsSlot && createPortal(
        <>
          <span className="shrink-0 text-xs font-medium text-zinc-200">Mask brush</span>

          <div role="group" aria-label="Brush mode" className="flex shrink-0 rounded-lg border border-zinc-800 bg-zinc-900/60 p-0.5">
            {([
              { value: 'keep', label: 'Keep', activeClass: 'bg-emerald-500/20 text-emerald-300' },
              { value: 'erase', label: 'Erase', activeClass: 'bg-rose-500/20 text-rose-300' },
            ] as const).map(({ value, label, activeClass }) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                disabled={running || !session}
                onClick={() => setMode(value)}
                title={`${label} brush (X to switch)`}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${mode === value ? activeClass : 'text-zinc-400 hover:text-zinc-100'}`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="flex shrink-0 items-center gap-2 text-xs text-zinc-400" title="Brush diameter in pixels ([ and ] keys)">
            <span>Size</span>
            <input
              type="range"
              min={MIN_BRUSH_SIZE}
              max={MAX_BRUSH_SIZE}
              step={1}
              value={size}
              disabled={running || !session}
              onChange={(e) => setSize(clampBrushSize(Number(e.target.value)))}
              className="w-24 accent-accent"
            />
            <span className="w-10 text-right tabular-nums text-zinc-300">{size} px</span>
          </label>

          <label className="flex shrink-0 items-center gap-2 text-xs text-zinc-400" title="Edge feathering (0% hard, 100% soft)">
            <span>Softness</span>
            <input
              type="range"
              min={MIN_SOFTNESS}
              max={MAX_SOFTNESS}
              step={1}
              value={softness}
              disabled={running || !session}
              onChange={(e) => setSoftness(clampSoftness(Number(e.target.value)))}
              className="w-20 accent-accent"
            />
            <span className="w-8 text-right tabular-nums text-zinc-300">{softness}%</span>
          </label>

          <button
            type="button"
            aria-pressed={showOverlay}
            disabled={running || !session}
            onClick={() => setShowOverlay((v) => !v)}
            title={showOverlay ? 'Show final transparent cut-out' : 'Tint erased areas in red so original pixels stay visible'}
            className={`shrink-0 rounded-md border px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${showOverlay ? 'border-accent/60 bg-accent/15 text-accent-light' : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-100'}`}
          >
            {showOverlay ? 'Overlay' : 'Cut-out'}
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={undo}
              disabled={running || !canUndo}
              title="Undo stroke (Ctrl/Cmd+Z)"
              aria-label="Undo stroke"
              className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
            >
              Undo
            </button>
            <button
              type="button"
              onClick={redo}
              disabled={running || !canRedo}
              title="Redo stroke (Ctrl/Cmd+Shift+Z)"
              aria-label="Redo stroke"
              className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-2 py-1 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
            >
              Redo
            </button>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={reset}
              disabled={running || !dirty}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100 disabled:opacity-50"
            >
              Reset
            </button>
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={apply}
              disabled={!canApply}
              aria-busy={running}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark disabled:opacity-50"
            >
              {running && <Spinner />}
              {running ? 'Applying…' : 'Apply'}
            </button>
          </div>
        </>,
        optionsSlot,
      )}
    </>
  )
}

function MaskBrushOverlay({
  session,
  loadError,
  canvasRef,
  workMaskRef,
  mode,
  size,
  softness,
  showOverlay,
  locked,
  onRedraw,
  onStrokeCommit,
}: {
  session: LoadedMaskSession | null
  loadError: string | null
  canvasRef: MutableRefObject<HTMLCanvasElement | null>
  workMaskRef: MutableRefObject<Uint8ClampedArray | null>
  mode: MaskBrushMode
  size: number
  softness: number
  showOverlay: boolean
  locked: boolean
  onRedraw: (mask: Uint8ClampedArray | null, overlay: boolean) => void
  onStrokeCommit: () => void
}): JSX.Element {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const containerSize = useElementSize(container)
  const strokeRef = useRef<StrokeState | null>(null)
  const [cursor, setCursor] = useState<Point2D | null>(null)

  const box = session ? computeImageBox(containerSize, session) : null
  const settings = { mode, size, softness }

  function pointerToImage(event: ReactPointerEvent<HTMLDivElement>): Point2D | null {
    if (!container || !box) return null
    const rect = container.getBoundingClientRect()
    return screenToImage(event.clientX, event.clientY, rect, box)
  }

  function updateCursor(event: ReactPointerEvent<HTMLDivElement>) {
    if (!container) return
    const rect = container.getBoundingClientRect()
    setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top })
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (locked || !session || !workMaskRef.current || event.button !== 0) return
    const pt = pointerToImage(event)
    if (!pt) return
    event.preventDefault()
    event.stopPropagation()
    container?.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    updateCursor(event)

    const changed = stampDab(
      { width: session.width, height: session.height, data: workMaskRef.current },
      pt.x,
      pt.y,
      settings,
    )
    strokeRef.current = { pointerId: event.pointerId, last: pt, changed }
    if (changed) onRedraw(workMaskRef.current, showOverlay)
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    updateCursor(event)
    const stroke = strokeRef.current
    if (!stroke || stroke.pointerId !== event.pointerId) return
    if (locked || event.buttons === 0) {
      finishStroke(event.pointerId)
      return
    }
    if (!session || !workMaskRef.current) return
    const pt = pointerToImage(event)
    if (!pt) return
    const changed = stampStrokeSegment(
      { width: session.width, height: session.height, data: workMaskRef.current },
      stroke.last,
      pt,
      settings,
    )
    stroke.last = pt
    if (changed) {
      stroke.changed = true
      onRedraw(workMaskRef.current, showOverlay)
    }
  }

  function finishStroke(pointerId: number) {
    const stroke = strokeRef.current
    if (!stroke || stroke.pointerId !== pointerId) return
    strokeRef.current = null
    if (stroke.changed) onStrokeCommit()
  }

  const diameter = box ? cursorDiameterPx(size, box.scale) : 0
  const innerDiameter = diameter * (1 - clampSoftness(softness) / 100)
  const ringBorder = mode === 'keep' ? 'border-emerald-400' : 'border-rose-400'

  return (
    <div
      ref={setContainer}
      tabIndex={-1}
      role="application"
      aria-label="Mask brush canvas"
      style={CHECKERBOARD}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finishStroke(e.pointerId)}
      onPointerCancel={(e) => finishStroke(e.pointerId)}
      onLostPointerCapture={(e) => finishStroke(e.pointerId)}
      onPointerLeave={() => setCursor(null)}
      className={`absolute inset-0 select-none overflow-hidden outline-none touch-none ${locked || !session ? 'cursor-default' : 'cursor-none'}`}
    >
      {session ? (
        <canvas
          ref={canvasRef}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center text-xs text-zinc-400">
          {loadError ?? 'Loading mask…'}
        </span>
      )}

      {cursor && session && !locked && diameter > 0 && (
        <div
          aria-hidden="true"
          style={{
            left: cursor.x - diameter / 2,
            top: cursor.y - diameter / 2,
            width: diameter,
            height: diameter,
          }}
          className={`pointer-events-none absolute rounded-full border-2 ${ringBorder} shadow-[0_0_0_1px_rgba(0,0,0,0.6)]`}
        >
          {softness > 0 && innerDiameter >= 3 && (
            <div
              style={{
                left: (diameter - innerDiameter) / 2 - 2,
                top: (diameter - innerDiameter) / 2 - 2,
                width: innerDiameter,
                height: innerDiameter,
              }}
              className="absolute rounded-full border border-dashed border-white/60"
            />
          )}
        </div>
      )}
    </div>
  )
}

function Spinner(): JSX.Element {
  return (
    <svg className="animate-spin" width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  )
}
