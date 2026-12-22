import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '@shared/stores/appStore'
import type { StudioImage } from './imageStudioStore'
import {
  HIDDEN_CARD,
  applyPrepareEvent,
  cardForStatus,
  failInstall,
  isTextField,
  opCopy,
  runInputFor,
  setupMessage,
  startInstall,
  type ImageOpDescriptor,
  type RunLock,
  type SetupCard,
} from './imageOps'
import { ImageOpIcon } from './imageOpIcons'
import { ImageOpNotReadyError, getImageOpStatus, prepareImageOp, runImageOpOnFile } from './imageOpsApi'
import { SetupCardView } from './SetupCardView'
import type { ImageOpActivity, ImageOpResult } from './ImageOpsToolbar'
import {
  DEFAULT_PREPARE_FOR_3D_PARAMS,
  MAX_PREPARE_MARGIN,
  MIN_PREPARE_MARGIN,
  PREPARE_RESOLUTIONS,
  clampPrepareMargin,
  hasEnabledPrepareStep,
  isDefaultPrepareParams,
  prepareNeedsSetup,
  prepareStepsSummary,
  type PrepareFor3DParams,
  type PrepareResolution,
} from './prepareFor3d'

interface PrepareFor3DControlProps {
  op: ImageOpDescriptor
  lock: RunLock
  blocked: boolean
  entries: StudioImage[]
  selected: StudioImage
  onResult: (result: ImageOpResult, source: StudioImage) => Promise<void>
  onActivity: (activity: ImageOpActivity | null) => void
  onActiveToolChange: (id: string | null) => void
}

interface PendingRun {
  input: StudioImage
  selectedId: string
}

function Spinner({ size = 13 }: { size?: number }): JSX.Element {
  return (
    <svg className="animate-spin" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  )
}

function Toggle({ checked, disabled, label, onChange }: {
  checked: boolean
  disabled: boolean
  label: string
  onChange: (next: boolean) => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-accent' : 'bg-zinc-700'}`}
    >
      <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-all ${checked ? 'left-[16px]' : 'left-[2px]'}`} />
    </button>
  )
}

/**
 * One-click "Prepare for 3D" split button with a small settings popover that
 * lets the user turn each pipeline step (remove background, auto-frame, resize)
 * on or off.
 */
export default function PrepareFor3DControl({
  op,
  lock,
  blocked,
  entries,
  selected,
  onResult,
  onActivity,
  onActiveToolChange,
}: PrepareFor3DControlProps): JSX.Element {
  const showError = useAppStore((s) => s.showError)
  const showToast = useAppStore((s) => s.showToast)
  const [params, setParams] = useState<PrepareFor3DParams>(DEFAULT_PREPARE_FOR_3D_PARAMS)
  const paramsRef = useRef(params)
  paramsRef.current = params
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [card, setCard] = useState<SetupCard>(HIDDEN_CARD)
  const [running, setRunning] = useState(false)
  const ready = useRef(false)
  const pending = useRef<PendingRun | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const copy = opCopy(op)

  // Close the settings popover on outside click or Escape.
  useEffect(() => {
    if (!settingsOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setSettingsOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isTextField(event.target)) {
        event.preventDefault()
        setSettingsOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [settingsOpen])

  async function run(target: PendingRun): Promise<boolean> {
    if (!lock.claim(op.id)) {
      showToast('Wait for the current image operation to finish')
      return false
    }
    setRunning(true)
    onActivity({ ids: [target.selectedId, target.input.id], label: copy.running })
    try {
      const current = paramsRef.current
      const result = await runImageOpOnFile(op.id, target.input.path, { ...current })
      await onResult({ op: op.id, path: result.path, maskPath: result.maskPath }, target.input)
      return true
    } catch (err) {
      if (err instanceof ImageOpNotReadyError) {
        ready.current = false
        pending.current = target
        await checkSetup()
      } else {
        showError(err instanceof Error ? err.message : String(err))
      }
      return false
    } finally {
      setRunning(false)
      onActivity(null)
      lock.release(op.id)
    }
  }

  async function checkSetup(): Promise<boolean> {
    setCard({ phase: 'checking' })
    try {
      const next = cardForStatus(await getImageOpStatus(op.id))
      setCard(next)
      ready.current = next.phase === 'hidden'
      return ready.current
    } catch (err) {
      setCard(HIDDEN_CARD)
      showError(err instanceof Error ? err.message : String(err))
      return false
    }
  }

  async function start(): Promise<void> {
    if (running || blocked || card.phase === 'checking' || card.phase === 'installing') return
    if (!hasEnabledPrepareStep(paramsRef.current)) return
    setSettingsOpen(false)
    onActiveToolChange(null)

    const target: PendingRun = { input: runInputFor(entries, selected, op.id), selectedId: selected.id }
    pending.current = target
    if (!prepareNeedsSetup(paramsRef.current) || ready.current || await checkSetup()) {
      await run(target)
    }
  }

  async function download(): Promise<void> {
    setCard((c) => startInstall(c))
    let failed = false
    try {
      await prepareImageOp(op.id, (event) => {
        if (event.error || event.cancelled) failed = true
        setCard((c) => applyPrepareEvent(c, event))
      })
    } catch (err) {
      failed = true
      setCard((c) => failInstall(c, err instanceof Error ? err.message : String(err)))
    }
    if (failed) return

    try {
      const status = await getImageOpStatus(op.id)
      if (!status.ready) {
        setCard((c) => failInstall(c, 'The setup did not finish. Try again.'))
        return
      }
    } catch (err) {
      setCard((c) => failInstall(c, err instanceof Error ? err.message : String(err)))
      return
    }

    ready.current = true
    setCard(HIDDEN_CARD)
    const target = pending.current
    pending.current = null
    if (target) await run(target)
  }

  const busy = running || blocked || card.phase === 'checking' || card.phase === 'installing'
  const hasStep = hasEnabledPrepareStep(params)
  const customized = !isDefaultPrepareParams(params)

  return (
    <div ref={containerRef} className="relative flex items-center">
      <button
        type="button"
        onClick={() => { void start() }}
        disabled={busy || !hasStep}
        aria-busy={running}
        title={prepareStepsSummary(params)}
        className="flex h-8 items-center gap-1.5 rounded-l-lg border border-r-0 border-zinc-700 bg-zinc-800/80 px-3 text-xs font-medium text-zinc-100 transition-colors hover:border-zinc-600 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {running ? <Spinner /> : <ImageOpIcon opId={op.id} size={14} />}
        {running ? 'Preparing…' : op.label}
      </button>

      <button
        type="button"
        onClick={() => setSettingsOpen((open) => !open)}
        disabled={running || card.phase === 'installing'}
        aria-expanded={settingsOpen}
        aria-haspopup="dialog"
        aria-label="Prepare for 3D settings"
        title="Configure Prepare for 3D steps"
        className={`relative flex h-8 w-7 items-center justify-center rounded-r-lg border transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
          settingsOpen
            ? 'border-accent bg-accent/20 text-accent-light'
            : 'border-zinc-700 bg-zinc-800/80 text-zinc-400 hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100'
        }`}
      >
        <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
        {customized && !settingsOpen && (
          <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
        )}
      </button>

      {settingsOpen && (
        <div
          role="dialog"
          aria-label="Prepare for 3D settings"
          className="absolute top-full right-0 z-30 mt-2 flex w-72 flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3.5 shadow-xl shadow-black/40"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-zinc-200">Prepare for 3D steps</span>
            {customized && (
              <button
                type="button"
                onClick={() => setParams(DEFAULT_PREPARE_FOR_3D_PARAMS)}
                className="text-[11px] font-medium text-zinc-400 transition-colors hover:text-zinc-100"
              >
                Reset
              </button>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs font-medium text-zinc-200">Remove background</div>
              <div className="text-[11px] text-zinc-500">Cut out the subject transparently</div>
            </div>
            <Toggle
              checked={params.remove_background}
              disabled={running}
              label="Remove background"
              onChange={(v) => setParams((p) => ({ ...p, remove_background: v }))}
            />
          </div>

          <div className="flex flex-col gap-2 border-t border-zinc-800/80 pt-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-200">Auto-frame</div>
                <div className="text-[11px] text-zinc-500">Center subject in a square frame</div>
              </div>
              <Toggle
                checked={params.auto_frame}
                disabled={running}
                label="Auto-frame"
                onChange={(v) => setParams((p) => ({ ...p, auto_frame: v }))}
              />
            </div>
            {params.auto_frame && (
              <label className="flex items-center gap-2 text-[11px] text-zinc-400">
                <span className="shrink-0">Margin</span>
                <input
                  type="range"
                  min={MIN_PREPARE_MARGIN}
                  max={MAX_PREPARE_MARGIN}
                  step={1}
                  value={params.margin}
                  disabled={running}
                  aria-label="Margin %"
                  onChange={(e) => setParams((p) => ({ ...p, margin: clampPrepareMargin(e.currentTarget.valueAsNumber) }))}
                  className="min-w-0 flex-1 accent-violet-500 cursor-pointer"
                />
                <span className="w-8 text-right tabular-nums text-zinc-300">{params.margin}%</span>
              </label>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-zinc-800/80 pt-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-200">Resize to target</div>
                <div className="text-[11px] text-zinc-500">Output at a generator-ready size</div>
              </div>
              <Toggle
                checked={params.resize}
                disabled={running}
                label="Resize to target"
                onChange={(v) => setParams((p) => ({ ...p, resize: v }))}
              />
            </div>
            {params.resize && (
              <label className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                <span>Resolution</span>
                <select
                  value={String(params.size)}
                  disabled={running}
                  aria-label="Resolution"
                  onChange={(e) => {
                    const next = Number(e.target.value) as PrepareResolution
                    if (PREPARE_RESOLUTIONS.includes(next)) setParams((p) => ({ ...p, size: next }))
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-200 focus:border-violet-500 focus:outline-none"
                >
                  {PREPARE_RESOLUTIONS.map((res) => (
                    <option key={res} value={String(res)}>{res} × {res}</option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {!hasStep && (
            <p className="text-[11px] text-amber-300/90">Enable at least one step to run Prepare for 3D.</p>
          )}
        </div>
      )}

      {card.phase !== 'hidden' && card.phase !== 'checking' && (
        <SetupCardView
          card={card}
          message={setupMessage(op, card.downloadBytes)}
          onDownload={() => { void download() }}
          onClose={() => { pending.current = null; setCard(HIDDEN_CARD) }}
        />
      )}
    </div>
  )
}
