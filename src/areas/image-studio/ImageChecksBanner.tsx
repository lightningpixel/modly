import { useEffect, useMemo, useState } from 'react'
import type { StudioImage } from './imageStudioStore'
import {
  analysisSampleDimensions,
  analyzeImageForChecks,
  extractAlphaPlane,
  resolveCheckFix,
  type ImageCheckFix,
  type ImageCheckWarning,
} from './imageChecks'

interface ImageChecksBannerProps {
  image: StudioImage
  /** Backend image op ids currently registered (from GET /image/ops). */
  availableOpIds: readonly string[]
  /** True while an image operation is running. */
  busy: boolean
  /** Trigger a one-click fix (run an op or open a tool). */
  onFix: (fix: ImageCheckFix) => void
}

function WarningIcon(): JSX.Element {
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-amber-400" aria-hidden="true">
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01" />
    </svg>
  )
}

/**
 * Analyzes `image` client-side on import and after each op (via an offscreen
 * canvas, without touching disk) and shows actionable warning pills with
 * one-click fix buttons. Renders nothing when all checks pass.
 */
export default function ImageChecksBanner({
  image,
  availableOpIds,
  busy,
  onFix,
}: ImageChecksBannerProps): JSX.Element | null {
  const [result, setResult] = useState<{ imageId: string; warnings: ImageCheckWarning[] } | null>(null)
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled || img.naturalWidth <= 0 || img.naturalHeight <= 0) return
      const sample = analysisSampleDimensions(img.naturalWidth, img.naturalHeight)
      let alpha: Uint8Array | null = null
      if (sample.width > 0 && sample.height > 0) {
        const canvas = document.createElement('canvas')
        canvas.width = sample.width
        canvas.height = sample.height
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(img, 0, 0, sample.width, sample.height)
          alpha = extractAlphaPlane(ctx.getImageData(0, 0, sample.width, sample.height).data)
        }
      }
      const report = analyzeImageForChecks({
        width: img.naturalWidth,
        height: img.naturalHeight,
        alpha,
        sampleWidth: sample.width,
        sampleHeight: sample.height,
      })
      if (!cancelled) {
        setResult({ imageId: image.id, warnings: report.warnings })
      }
    }
    img.onerror = () => {
      if (!cancelled) setResult({ imageId: image.id, warnings: [] })
    }
    img.src = image.previewUrl
    return () => { cancelled = true }
  }, [image.id, image.previewUrl])

  const opSet = useMemo(() => new Set(availableOpIds), [availableOpIds])
  const warnings = result && result.imageId === image.id ? result.warnings : []

  if (warnings.length === 0 || dismissedFor === image.id) return null

  return (
    <div
      role="status"
      aria-label="Image checks"
      className="flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {warnings.map((warning) => {
          const fix = resolveCheckFix(warning, opSet)
          return (
            <div
              key={warning.id}
              title={warning.detail}
              className="flex items-center gap-2 rounded-lg border border-amber-500/20 bg-zinc-950/60 px-2.5 py-1 text-xs text-amber-100"
            >
              <WarningIcon />
              <span>{warning.title}</span>
              {fix && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onFix(fix)}
                  className="rounded-md bg-amber-400/20 px-2 py-0.5 text-[11px] font-semibold text-amber-200 transition-colors hover:bg-amber-400/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {fix.label}
                </button>
              )}
            </div>
          )
        })}
      </div>

      <button
        type="button"
        onClick={() => setDismissedFor(image.id)}
        title="Dismiss warnings for this image"
        aria-label="Dismiss image warnings"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-amber-300/70 transition-colors hover:bg-amber-500/15 hover:text-amber-100"
      >
        <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
  )
}
