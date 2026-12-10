import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { StudioImage } from './imageStudioStore'
import { isInteractive, isTextField } from './imageOps'
import {
  DEFAULT_ADJUSTMENTS,
  ENHANCE_STEP,
  MAX_ENHANCE,
  MIN_ENHANCE,
  adjustedDimensions,
  applyToneToRgba,
  clampEnhance,
  formatEnhancePercent,
  hasAdjustments,
  previewDimensions,
  rotateBy,
  toggleFlipHorizontal,
  toggleFlipVertical,
  type AdjustmentState,
} from './adjustments'

// The basic adjustments tool: rotate 90°, flip horizontal/vertical, auto levels,
// brightness and contrast with a live canvas preview over the checkerboard.

interface AdjustToolProps {
  /** The image adjusted: its source when the selection is itself an adjustment. */
  input: StudioImage
  optionsSlot: HTMLElement | null
  overlaySlot: HTMLElement | null
  running: boolean
  busy: boolean
  /** Runs the adjustment op; true when the result was added to the history. */
  onApply: (state: AdjustmentState) => Promise<boolean>
  onCancel: () => void
}

interface LoadedBuffer {
  naturalWidth: number
  naturalHeight: number
  previewWidth: number
  previewHeight: number
  pixels: Uint8ClampedArray
}

const CHECKERBOARD: CSSProperties = {
  backgroundColor: '#18181b',
  backgroundImage: 'repeating-conic-gradient(#27272a 0% 25%, transparent 0% 50%)',
  backgroundSize: '20px 20px',
}

const TRANSFORM_BUTTON_CLASS =
  'flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50'

function Icon({ d, size = 14 }: { d: string; size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

const ICONS = {
  rotateLeft:  'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5',
  rotateRight: 'M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5',
  flipH:       'M12 3v18M8 7l-5 5 5 5V7zM16 7l5 5-5 5V7z',
  flipV:       'M3 12h18M7 8l5-5 5 5H7zM7 16l5 5 5-5H7z',
}

function Spinner(): JSX.Element {
  return (
    <svg className="animate-spin" width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  )
}

export default function AdjustTool({
  input,
  optionsSlot,
  overlaySlot,
  running,
  busy,
  onApply,
  onCancel,
}: AdjustToolProps): JSX.Element {
  const [state, setState] = useState<AdjustmentState>(DEFAULT_ADJUSTMENTS)
  const [buffer, setBuffer] = useState<LoadedBuffer | null>(null)

  // Decode the input once into a capped RGBA buffer so live slider drags stay smooth.
  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled || img.naturalWidth <= 0 || img.naturalHeight <= 0) return
      const { width, height } = previewDimensions(img.naturalWidth, img.naturalHeight)
      const offscreen = document.createElement('canvas')
      offscreen.width = width
      offscreen.height = height
      const ctx = offscreen.getContext('2d')
      if (!ctx) return
      ctx.drawImage(img, 0, 0, width, height)
      const data = ctx.getImageData(0, 0, width, height)
      setBuffer({
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        previewWidth: width,
        previewHeight: height,
        pixels: data.data,
      })
    }
    img.src = input.previewUrl
    return () => { cancelled = true }
  }, [input.previewUrl])

  const changed = hasAdjustments(state)
  const canApply = changed && !busy

  const apply = useCallback(() => {
    if (!canApply) return
    void onApply(state)
  }, [canApply, state, onApply])

  // Enter applies, Esc cancels (capture phase, mirroring CropTool).
  const keys = useRef({ apply, onCancel })
  keys.current = { apply, onCancel }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape' && !isTextField(event.target)) {
        event.preventDefault()
        keys.current.onCancel()
      } else if (event.key === 'Enter' && !event.repeat && !isInteractive(event.target)) {
        event.preventDefault()
        keys.current.apply()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const dims = buffer ? adjustedDimensions(buffer.naturalWidth, buffer.naturalHeight, state.rotate) : null

  return (
    <>
      {overlaySlot && createPortal(
        <AdjustPreview input={input} buffer={buffer} state={state} />,
        overlaySlot,
      )}

      {optionsSlot && createPortal(
        <>
          <span className="shrink-0 text-xs font-medium text-zinc-200">Adjust</span>

          <div role="group" aria-label="Rotate and flip" className="flex shrink-0 items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5">
            <button type="button" disabled={running} title="Rotate 90° left" aria-label="Rotate 90° left"
              onClick={() => setState((s) => rotateBy(s, 270))}
              className={TRANSFORM_BUTTON_CLASS}>
              <Icon d={ICONS.rotateLeft} />
            </button>
            <button type="button" disabled={running} title="Rotate 90° right" aria-label="Rotate 90° right"
              onClick={() => setState((s) => rotateBy(s, 90))}
              className={TRANSFORM_BUTTON_CLASS}>
              <Icon d={ICONS.rotateRight} />
            </button>
            <span className="mx-0.5 h-4 w-px bg-zinc-800" aria-hidden="true" />
            <button type="button" disabled={running} aria-pressed={state.flip_horizontal} title="Flip horizontal" aria-label="Flip horizontal"
              onClick={() => setState(toggleFlipHorizontal)}
              className={`${TRANSFORM_BUTTON_CLASS} ${state.flip_horizontal ? 'bg-zinc-700 text-zinc-100' : ''}`}>
              <Icon d={ICONS.flipH} />
            </button>
            <button type="button" disabled={running} aria-pressed={state.flip_vertical} title="Flip vertical" aria-label="Flip vertical"
              onClick={() => setState(toggleFlipVertical)}
              className={`${TRANSFORM_BUTTON_CLASS} ${state.flip_vertical ? 'bg-zinc-700 text-zinc-100' : ''}`}>
              <Icon d={ICONS.flipV} />
            </button>
          </div>

          <button type="button" disabled={running} aria-pressed={state.auto_levels}
            onClick={() => setState((s) => ({ ...s, auto_levels: !s.auto_levels }))}
            title="Stretch dark and bright levels automatically while preserving colour balance"
            className={`shrink-0 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
              state.auto_levels
                ? 'border-accent bg-accent/20 text-accent-light'
                : 'border-zinc-800 bg-zinc-900/60 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100'
            }`}>
            Auto levels
          </button>

          <label className="flex shrink-0 items-center gap-2 text-[11px] text-zinc-400">
            <span>Brightness</span>
            <input
              type="range"
              min={MIN_ENHANCE}
              max={MAX_ENHANCE}
              step={ENHANCE_STEP}
              value={state.brightness}
              disabled={running}
              aria-label="Brightness"
              onChange={(e) => setState((s) => ({ ...s, brightness: clampEnhance(e.currentTarget.valueAsNumber) }))}
              className="w-24 accent-violet-500 cursor-pointer disabled:cursor-default"
            />
            <span className="w-9 text-right tabular-nums text-zinc-300">{formatEnhancePercent(state.brightness)}</span>
          </label>

          <label className="flex shrink-0 items-center gap-2 text-[11px] text-zinc-400">
            <span>Contrast</span>
            <input
              type="range"
              min={MIN_ENHANCE}
              max={MAX_ENHANCE}
              step={ENHANCE_STEP}
              value={state.contrast}
              disabled={running}
              aria-label="Contrast"
              onChange={(e) => setState((s) => ({ ...s, contrast: clampEnhance(e.currentTarget.valueAsNumber) }))}
              className="w-24 accent-violet-500 cursor-pointer disabled:cursor-default"
            />
            <span className="w-9 text-right tabular-nums text-zinc-300">{formatEnhancePercent(state.contrast)}</span>
          </label>

          {dims && (
            <span className="shrink-0 text-[11px] tabular-nums text-zinc-500">
              {dims.width} × {dims.height} px
            </span>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => setState(DEFAULT_ADJUSTMENTS)} disabled={running || !changed}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100 disabled:opacity-50">
              Reset
            </button>
            <button type="button" onClick={onCancel}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100">
              Cancel
            </button>
            <button type="button" onClick={apply} disabled={!canApply} aria-busy={running}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark disabled:opacity-50">
              {running && <Spinner />}
              {running ? 'Adjusting…' : 'Apply'}
            </button>
          </div>
        </>,
        optionsSlot,
      )}
    </>
  )
}

function AdjustPreview({
  input,
  buffer,
  state,
}: {
  input: StudioImage
  buffer: LoadedBuffer | null
  state: AdjustmentState
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !buffer) return
    const { previewWidth: w, previewHeight: h, pixels } = buffer
    const out = adjustedDimensions(w, h, state.rotate)

    const toned = applyToneToRgba(pixels, state)
    const scratch = document.createElement('canvas')
    scratch.width = w
    scratch.height = h
    const scratchCtx = scratch.getContext('2d')
    if (!scratchCtx) return
    const imageData = scratchCtx.createImageData(w, h)
    imageData.data.set(toned)
    scratchCtx.putImageData(imageData, 0, 0)

    canvas.width = out.width
    canvas.height = out.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, out.width, out.height)
    ctx.save()
    ctx.translate(out.width / 2, out.height / 2)
    ctx.scale(state.flip_horizontal ? -1 : 1, state.flip_vertical ? -1 : 1)
    ctx.rotate((state.rotate * Math.PI) / 180)
    ctx.drawImage(scratch, -w / 2, -h / 2, w, h)
    ctx.restore()
  }, [buffer, state])

  return (
    <div className="absolute inset-0 flex items-center justify-center overflow-hidden" style={CHECKERBOARD}>
      {buffer ? (
        <canvas
          ref={canvasRef}
          aria-label={`Live adjustment preview of ${input.name}`}
          className="h-full w-full object-contain"
        />
      ) : (
        <img
          src={input.previewUrl}
          alt={input.name}
          draggable={false}
          className="h-full w-full object-contain"
        />
      )}
    </div>
  )
}
