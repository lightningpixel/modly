import { Component, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Canvas } from '@react-three/fiber'
import { Environment, Lightformer, OrbitControls, useGLTF } from '@react-three/drei'
import * as THREE from 'three'
import { useAppStore } from '@shared/stores/appStore'
import { useNavStore } from '@shared/stores/navStore'
import { useApi } from '@shared/hooks/useApi'
import { redoDepth, undoDepth } from '@shared/stores/meshHistory'
import { apiErrorMessage, isMeshUpdate, meshPathFromUrl } from '@areas/generate/meshEditPanel'
import type { ProjectedAssetLibraryEntry } from '@areas/generate/assetLibraryProjection'
import { getDefaultAssetLibraryService } from '@areas/generate/assetLibraryService'
import {
  filterVisibleAssetLibraryEntries,
  isAssetLibraryEntryOpenable,
  openAssetLibraryEntry,
  sortAssetLibraryEntries,
} from '@areas/generate/assetLibraryUi'
import {
  CUSTOM_PRINTER_ID,
  MAX_VOLUME_MM,
  MIN_VOLUME_MM,
  PRINTER_PRESETS,
  checkFit,
  createLatestGuard,
  describeOverflow,
  errorForModel,
  isGlbUrl,
  formatMm,
  formatVolume,
  modelSizeMm,
  parsePrintScale,
  parsePrinterChoice,
  resolveBuildVolume,
  type BuildVolume,
  type ModelError,
  type PrintScale,
  type PrinterChoice,
} from './printBed'
import { slicerSourceToken } from '@areas/generate/orcaSlicerLink'
import { usePrintStore } from './printStore'
import {
  MAX_PRINT_SIZE_MM,
  MIN_PRINT_SIZE_MM,
  PRINT_SIZE_AXES,
  axisExtentMm,
  fitToPlatePlan,
  formatEditableMm,
  isTargetSizeUnchanged,
  previewScaledVolume,
  setRealScaleParams,
  uniformScaleFactor,
  type PrintSizeAxis,
} from './printSizing'
import { disposeObject, groundPlacement } from '@shared/three/meshScene'

const PRINTER_STORAGE_KEY = 'modly.print.printer'

function readStoredPrinter(): PrinterChoice {
  try { return parsePrinterChoice(localStorage.getItem(PRINTER_STORAGE_KEY)) } catch { return parsePrinterChoice(null) }
}

/** A model's bounding-box size, in its own (glTF) units. */
type Size3 = { x: number, y: number, z: number }

// ─── 3D scene (millimetres) ──────────────────────────────────────────────────

/** Plate grid: a line every 10 mm, a brighter one every 50 mm. */
function PlateGrid({ volume }: { volume: BuildVolume }): JSX.Element {
  const [minor, major] = useMemo(() => {
    const minorPoints: number[] = []
    const majorPoints: number[] = []
    const w = volume.width / 2
    const d = volume.depth / 2
    for (let x = 0; x <= volume.width + 1e-6; x += 10) {
      const target = Math.round(x) % 50 === 0 ? majorPoints : minorPoints
      target.push(x - w, 0, -d, x - w, 0, d)
    }
    for (let z = 0; z <= volume.depth + 1e-6; z += 10) {
      const target = Math.round(z) % 50 === 0 ? majorPoints : minorPoints
      target.push(-w, 0, z - d, w, 0, z - d)
    }
    const geometry = (points: number[]) => {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3))
      return g
    }
    return [geometry(minorPoints), geometry(majorPoints)]
  }, [volume.width, volume.depth])

  useEffect(() => () => { minor.dispose(); major.dispose() }, [minor, major])

  return (
    <group position={[0, 0.05, 0]}>
      <lineSegments geometry={minor}><lineBasicMaterial color="#303036" /></lineSegments>
      <lineSegments geometry={major}><lineBasicMaterial color="#4a4a52" /></lineSegments>
    </group>
  )
}

function BuildPlate({ volume, fits }: { volume: BuildVolume, fits: boolean }): JSX.Element {
  const edges = useMemo(
    () => new THREE.EdgesGeometry(new THREE.BoxGeometry(volume.width, volume.height, volume.depth)),
    [volume.width, volume.height, volume.depth],
  )
  useEffect(() => () => edges.dispose(), [edges])

  return (
    <group>
      <mesh position={[0, -1, 0]}>
        <boxGeometry args={[volume.width, 2, volume.depth]} />
        <meshStandardMaterial color="#202024" roughness={0.9} />
      </mesh>
      <PlateGrid volume={volume} />
      <lineSegments geometry={edges} position={[0, volume.height / 2, 0]}>
        <lineBasicMaterial color={fits ? '#52525b' : '#ef4444'} />
      </lineSegments>
    </group>
  )
}

/** Live 3D bounding-box wireframe around the model in millimetres (T-H3). */
function ModelBoundingBox({ size, fits }: { size: BuildVolume, fits: boolean }): JSX.Element {
  const { boxEdges, xLine, zLine, yLine } = useMemo(() => {
    const w = Math.max(size.width, 0.01)
    const h = Math.max(size.height, 0.01)
    const d = Math.max(size.depth, 0.01)
    const seg = (pts: number[]) => {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
      return g
    }
    const hw = w / 2
    const hd = d / 2
    return {
      boxEdges: new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
      // Width (X) along the front-bottom edge, Depth (Z) along the right-bottom edge, Height (Y) along the front-left edge.
      xLine: seg([-hw, 0.15, hd, hw, 0.15, hd]),
      zLine: seg([hw, 0.15, -hd, hw, 0.15, hd]),
      yLine: seg([-hw, 0, hd, -hw, h, hd]),
    }
  }, [size.width, size.height, size.depth])

  useEffect(() => () => {
    boxEdges.dispose()
    xLine.dispose()
    zLine.dispose()
    yLine.dispose()
  }, [boxEdges, xLine, zLine, yLine])

  return (
    <group>
      <lineSegments geometry={boxEdges} position={[0, size.height / 2, 0]}>
        <lineBasicMaterial color={fits ? '#8b5cf6' : '#f87171'} transparent opacity={0.45} />
      </lineSegments>
      <lineSegments geometry={xLine}><lineBasicMaterial color="#f87171" /></lineSegments>
      <lineSegments geometry={zLine}><lineBasicMaterial color="#60a5fa" /></lineSegments>
      <lineSegments geometry={yLine}><lineBasicMaterial color="#34d399" /></lineSegments>
    </group>
  )
}

/** The model at its printed size, centred on the plate and resting on it. */
function PlacedModel({ url, mmPerUnit, previewScale, onSize }: {
  url: string
  mmPerUnit: number
  previewScale: number
  onSize: (size: Size3) => void
}): JSX.Element {
  const { scene } = useGLTF(url)

  const placement = useMemo(() => groundPlacement(scene), [scene])

  useEffect(() => {
    const { x, y, z } = placement.size
    onSize({ x, y, z })
  }, [placement, onSize])

  // Free the loader cache and GPU memory when the model changes, as Generate does.
  useEffect(() => () => {
    useGLTF.clear(url)
    disposeObject(scene)
  }, [url, scene])

  return (
    <group scale={mmPerUnit * previewScale}>
      <group position={placement.offset}>
        <primitive object={scene} />
      </group>
    </group>
  )
}

class ModelBoundary extends Component<{ children: ReactNode, resetKey: string, onError: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }
  componentDidCatch(error: Error): void {
    console.warn('[PrintPage] Failed to load model:', error.message)
    this.props.onError()
  }
  componentDidUpdate(prev: { resetKey: string }): void {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false })
  }
  render(): ReactNode { return this.state.failed ? null : this.props.children }
}

function PlateScene({ volume, modelUrl, mmPerUnit, previewScale, bboxSize, showDimensions, fits, onSize, onError }: {
  volume: BuildVolume
  modelUrl: string | null
  /** Null until the print scale is known: the model is not placed before. */
  mmPerUnit: number | null
  /** Live preview multiplier while typing a target mm size (1 when idle). */
  previewScale: number
  bboxSize: BuildVolume | null
  showDimensions: boolean
  fits: boolean
  onSize: (size: Size3) => void
  onError: () => void
}): JSX.Element {
  const span = Math.max(volume.width, volume.depth, volume.height)
  return (
    <Canvas
      camera={{ position: [span * 0.9, span * 0.85, span * 1.25], fov: 45, near: 1, far: span * 40 }}
      dpr={[1, 2]}
      gl={{ antialias: true, outputColorSpace: THREE.SRGBColorSpace }}
    >
      <color attach="background" args={['#18181b']} />
      <ambientLight intensity={0.5} />
      <directionalLight position={[span, span * 2, span]} intensity={1.2} />
      <directionalLight position={[-span, span * 0.5, -span]} intensity={0.4} />
      <Environment background={false}>
        <Lightformer intensity={2} position={[0, 4, 4]} scale={8} />
        <Lightformer intensity={0.5} position={[-4, 2, -4]} scale={6} />
      </Environment>

      <BuildPlate volume={volume} fits={fits} />
      {modelUrl && mmPerUnit !== null && (
        <ModelBoundary resetKey={modelUrl} onError={onError}>
          <Suspense fallback={null}>
            <PlacedModel key={modelUrl} url={modelUrl} mmPerUnit={mmPerUnit} previewScale={previewScale} onSize={onSize} />
          </Suspense>
        </ModelBoundary>
      )}
      {modelUrl && showDimensions && bboxSize && (
        <ModelBoundingBox size={bboxSize} fits={fits} />
      )}

      <OrbitControls
        makeDefault
        target={[0, volume.height / 4, 0]}
        minDistance={20}
        maxDistance={span * 8}
        enableDamping
        dampingFactor={0.05}
      />
    </Canvas>
  )
}

// ─── Side panel ──────────────────────────────────────────────────────────────

const FIELD = 'h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 text-xs text-zinc-200 focus:outline-none focus-visible:border-accent/50'

function Section({ title, children }: { title: string, children: ReactNode }): JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <p className="text-[10px] uppercase tracking-wider text-zinc-500">{title}</p>
      {children}
    </section>
  )
}

function VolumeInput({ label, value, onChange }: { label: string, value: number, onChange: (value: number) => void }): JSX.Element {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="text-[10px] text-zinc-500">{label}</span>
      <input
        type="number"
        min={MIN_VOLUME_MM}
        max={MAX_VOLUME_MM}
        step={1}
        value={value}
        onChange={(event) => { const v = Number(event.target.value); if (Number.isFinite(v)) onChange(v) }}
        className={FIELD}
      />
    </label>
  )
}

export default function PrintPage(): JSX.Element {
  const apiUrl = useAppStore((s) => s.apiUrl)
  const currentJob = useAppStore((s) => s.currentJob)
  const meshHistory = useAppStore((s) => s.meshHistory)
  const applyMeshEdit = useAppStore((s) => s.applyMeshEdit)
  const undoMesh = useAppStore((s) => s.undoMesh)
  const redoMesh = useAppStore((s) => s.redoMesh)
  const navigate = useNavStore((s) => s.navigate)
  const source = usePrintStore((s) => s.source)
  const libraryHistory = usePrintStore((s) => s.libraryHistory)
  const setSource = usePrintStore((s) => s.setSource)
  const applyLibraryEdit = usePrintStore((s) => s.applyLibraryEdit)
  const undoLibrary = usePrintStore((s) => s.undoLibrary)
  const redoLibrary = usePrintStore((s) => s.redoLibrary)
  const { runMeshOp } = useApi()
  const service = useMemo(() => getDefaultAssetLibraryService(), [])

  const [printer, setPrinter] = useState<PrinterChoice>(readStoredPrinter)
  const [assets, setAssets] = useState<ProjectedAssetLibraryEntry[]>([])
  // Both are kept with the model they belong to, so a stale one never shows.
  const [modelSize, setModelSize] = useState<{ modelUrl: string, size: Size3 } | null>(null)
  const [scale, setScale] = useState<{ modelUrl: string, value: PrintScale } | null>(null)
  const [error, setError] = useState<ModelError | null>(null)
  const [sizeAxis, setSizeAxis] = useState<PrintSizeAxis>('longest')
  const [targetMmInput, setTargetMmInput] = useState<string>('')
  const [showDimensions, setShowDimensions] = useState<boolean>(true)
  const [resizing, setResizing] = useState<boolean>(false)
  const [resizeError, setResizeError] = useState<ModelError | null>(null)
  // A library asset opens asynchronously: only the latest choice may apply.
  const [sourceGuard] = useState(createLatestGuard)

  useEffect(() => {
    let cancelled = false
    service.list()
      .then((result) => {
        if (cancelled || !result.success) return
        const meshes = filterVisibleAssetLibraryEntries(result.entries).filter(isAssetLibraryEntryOpenable)
        setAssets(sortAssetLibraryEntries(meshes, 'date'))
      })
      .catch(() => { /* the picker just lists fewer assets */ })
    return () => { cancelled = true }
  }, [service])

  function changePrinter(next: PrinterChoice) {
    setPrinter(next)
    try { localStorage.setItem(PRINTER_STORAGE_KEY, JSON.stringify(next)) } catch { /* private mode / quota */ }
  }

  // GLB only: splats have no plate size, and imports are converted to GLB.
  const currentUrl = currentJob?.status === 'done' && currentJob.outputUrl && isGlbUrl(currentJob.outputUrl)
    ? currentJob.outputUrl
    : null
  const sourceUrl = source.kind === 'library' ? source.url : currentUrl
  const modelUrl = sourceUrl ? `${apiUrl}${sourceUrl}` : null
  const loadError = errorForModel(error, modelUrl)

  async function chooseSource(value: string) {
    const ticket = sourceGuard.take()
    setError(null)
    if (value === 'current') { setSource({ kind: 'current' }); return }
    const entry = assets.find((a) => a.id === value)
    if (!entry) return
    const result = await openAssetLibraryEntry(service, entry)
    if (!sourceGuard.isLatest(ticket)) return
    if (!result.success) { setError({ modelUrl, message: result.message }); return }
    setSource({ kind: 'library', id: entry.id, name: entry.displayName, url: result.selection.job.outputUrl ?? '' })
  }

  // The print scale comes from the backend's slicer rule, so the size on the
  // plate is the size OrcaSlicer receives, calibrated or not.
  useEffect(() => {
    if (!modelUrl) return
    const token = slicerSourceToken(sourceUrl ?? undefined)
    if (!token) {
      setError({ modelUrl, message: 'This model cannot be sized for printing.' })
      return
    }
    let cancelled = false
    fetch(`${apiUrl}/export/print-scale/${token}`)
      .then(async (response) => (response.ok ? parsePrintScale(await response.json()) : null))
      .catch(() => null)
      .then((value) => {
        if (cancelled) return
        if (value) setScale({ modelUrl, value })
        else setError({ modelUrl, message: 'The print size of this model could not be read.' })
      })
    return () => { cancelled = true }
  }, [apiUrl, sourceUrl, modelUrl])

  const onSize = useCallback((size: Size3) => {
    if (modelUrl) setModelSize({ modelUrl, size })
  }, [modelUrl])

  const printScale = scale?.modelUrl === modelUrl ? scale.value : null
  const sizeUnits = modelSize?.modelUrl === modelUrl ? modelSize.size : null
  const measured = useMemo(
    () => (printScale && sizeUnits
      ? { size: modelSizeMm(sizeUnits, printScale.mmPerUnit), calibrated: printScale.calibrated }
      : null),
    [printScale, sizeUnits],
  )

  // Keep the target mm input synchronized when the model or selected axis changes.
  useEffect(() => {
    if (!measured) { setTargetMmInput(''); return }
    setTargetMmInput(formatEditableMm(axisExtentMm(measured.size, sizeAxis)))
  }, [modelUrl, measured, sizeAxis])

  const parsedTargetMm = Number(targetMmInput)
  const previewScale = measured && Number.isFinite(parsedTargetMm) && parsedTargetMm > 0
    ? (uniformScaleFactor(measured.size, sizeAxis, parsedTargetMm) ?? 1)
    : 1
  const displayedSize = measured && Number.isFinite(parsedTargetMm) && parsedTargetMm > 0
    ? (previewScaledVolume(measured.size, sizeAxis, parsedTargetMm) ?? measured.size)
    : (measured?.size ?? null)

  const volume = resolveBuildVolume(printer)
  const fit = displayedSize ? checkFit(displayedSize, volume) : null
  const activeResizeError = errorForModel(resizeError, modelUrl)

  const activeHistory = source.kind === 'library' ? libraryHistory : meshHistory
  const canUndo = undoDepth(activeHistory) > 0
  const canRedo = redoDepth(activeHistory) > 0

  const handleUndo = useCallback(() => {
    if (resizing) return
    if (source.kind === 'library') undoLibrary()
    else undoMesh()
  }, [resizing, source.kind, undoLibrary, undoMesh])

  const handleRedo = useCallback(() => {
    if (resizing) return
    if (source.kind === 'library') redoLibrary()
    else redoMesh()
  }, [resizing, source.kind, redoLibrary, redoMesh])

  const applyScale = useCallback(async (axis: PrintSizeAxis, targetMm: number) => {
    if (!modelUrl || !sourceUrl || resizing) return
    const params = setRealScaleParams(axis, targetMm)
    if (!params) return
    const startSourceUrl = sourceUrl
    const startModelUrl = modelUrl
    setResizing(true)
    setResizeError(null)
    try {
      const response = await runMeshOp('set_real_scale', meshPathFromUrl(startSourceUrl), params)
      const latestSource = usePrintStore.getState().source
      const latestCurrentUrl = useAppStore.getState().currentJob?.outputUrl ?? null
      const latestSourceUrl = latestSource.kind === 'library' ? latestSource.url : latestCurrentUrl
      if (latestSourceUrl !== startSourceUrl) return
      if (isMeshUpdate(response)) {
        if (latestSource.kind === 'library') applyLibraryEdit(response.url)
        else applyMeshEdit(response.url)
      }
    } catch (err) {
      setResizeError({ modelUrl: startModelUrl, message: apiErrorMessage(err) })
    } finally {
      setResizing(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runMeshOp is created per render
  }, [modelUrl, sourceUrl, resizing, applyLibraryEdit, applyMeshEdit])

  const handleApplyTargetSize = useCallback(() => {
    if (!measured) return
    void applyScale(sizeAxis, parsedTargetMm)
  }, [measured, applyScale, sizeAxis, parsedTargetMm])

  const handleFitToPlate = useCallback(() => {
    if (!measured) return
    const plan = fitToPlatePlan(measured.size, volume)
    if (!plan) return
    void applyScale(plan.axis, plan.sizeMm)
  }, [measured, volume, applyScale])

  const canApplySize = Boolean(
    measured &&
    !resizing &&
    setRealScaleParams(sizeAxis, parsedTargetMm) !== null &&
    !isTargetSizeUnchanged(measured.size, sizeAxis, parsedTargetMm, measured.calibrated),
  )

  return (
    <div className="flex h-full w-full overflow-hidden">
      <aside className="flex w-72 shrink-0 flex-col gap-5 overflow-y-auto border-r border-zinc-800 bg-surface-400/60 px-4 py-5">
        <div>
          <h1 className="text-[17px] font-semibold tracking-tight text-zinc-100">Print</h1>
          <p className="mt-0.5 text-[11px] text-zinc-500">See the model on your printer's build plate at the size the slicer gets.</p>
        </div>

        <Section title="Model">
          <select
            aria-label="Model to print"
            value={source.kind === 'library' ? source.id : 'current'}
            onChange={(event) => { void chooseSource(event.target.value) }}
            className={FIELD}
          >
            <option value="current">Current mesh (Generate){currentUrl ? '' : ' — none'}</option>
            {source.kind === 'library' && !assets.some((a) => a.id === source.id) && (
              <option value={source.id}>{source.name}</option>
            )}
            {assets.length > 0 && (
              <optgroup label="Library">
                {assets.map((entry) => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
              </optgroup>
            )}
          </select>
          {loadError && <p role="alert" className="text-[11px] text-amber-300">{loadError}</p>}
        </Section>

        <Section title="Printer">
          <select
            aria-label="Printer"
            value={printer.presetId}
            onChange={(event) => changePrinter({ ...printer, presetId: event.target.value })}
            className={FIELD}
          >
            {PRINTER_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
            <option value={CUSTOM_PRINTER_ID}>Custom…</option>
          </select>
          {printer.presetId === CUSTOM_PRINTER_ID ? (
            <div className="flex gap-2">
              {(['width', 'depth', 'height'] as const).map((side) => (
                <VolumeInput
                  key={side}
                  label={`${side[0].toUpperCase()}${side.slice(1)} (mm)`}
                  value={printer.custom[side]}
                  onChange={(value) => changePrinter({ ...printer, custom: { ...printer.custom, [side]: value } })}
                />
              ))}
            </div>
          ) : null}
          <p className="text-[11px] text-zinc-500">Build volume: {formatVolume(volume)}</p>
        </Section>

        {measured && displayedSize && fit && (
          <Section title="Size">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs tabular-nums text-zinc-200">{formatVolume(displayedSize)}</p>
              <button
                type="button"
                aria-pressed={showDimensions}
                onClick={() => setShowDimensions((v) => !v)}
                className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  showDimensions
                    ? 'border-accent/50 bg-accent/15 text-accent-light'
                    : 'border-zinc-800 bg-zinc-900/70 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                Box
              </button>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex gap-2">
                <select
                  aria-label="Axis to size"
                  value={sizeAxis}
                  disabled={resizing}
                  onChange={(event) => setSizeAxis(event.target.value as PrintSizeAxis)}
                  className={`${FIELD} flex-1`}
                >
                  {PRINT_SIZE_AXES.map((axis) => (
                    <option key={axis.id} value={axis.id}>{axis.label}</option>
                  ))}
                </select>
                <div className="relative w-24 shrink-0">
                  <input
                    aria-label="Target size in millimetres"
                    type="number"
                    min={MIN_PRINT_SIZE_MM}
                    max={MAX_PRINT_SIZE_MM}
                    step={1}
                    value={targetMmInput}
                    disabled={resizing}
                    onChange={(event) => setTargetMmInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && canApplySize) {
                        event.preventDefault()
                        handleApplyTargetSize()
                      }
                    }}
                    className={`${FIELD} pr-7 tabular-nums`}
                  />
                  <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-zinc-500">mm</span>
                </div>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleApplyTargetSize}
                  disabled={!canApplySize}
                  className="flex-1 rounded-lg bg-accent px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark disabled:opacity-40"
                >
                  {resizing ? 'Scaling…' : 'Apply size'}
                </button>
                <button
                  type="button"
                  onClick={handleFitToPlate}
                  disabled={resizing}
                  title="Uniformly scale to fill the selected printer's build volume"
                  className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
                >
                  Fit to plate
                </button>
              </div>

              {(canUndo || canRedo) && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={resizing || !canUndo}
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    onClick={handleRedo}
                    disabled={resizing || !canRedo}
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
                  >
                    Redo
                  </button>
                </div>
              )}
            </div>

            {activeResizeError && (
              <p role="alert" className="rounded-lg border border-red-500/40 bg-red-950/60 px-2.5 py-1.5 text-[11px] text-red-200">
                {activeResizeError}
              </p>
            )}

            {fit.fits ? (
              <p role="status" className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-300">
                Fits the build volume.
              </p>
            ) : (
              <p role="alert" className="rounded-lg border border-red-500/40 bg-red-950/60 px-2.5 py-1.5 text-[11px] text-red-200">
                {describeOverflow(displayedSize, volume, fit.over)}
              </p>
            )}
            {!measured.calibrated && (
              <p role="note" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                <b>Provisional size.</b> Set a target size above or click <b>Fit to plate</b> to bake a calibrated real size for export and slicing.
              </p>
            )}
          </Section>
        )}
      </aside>

      <div className="relative min-w-0 flex-1 bg-surface-400">
        <PlateScene
          volume={volume}
          modelUrl={modelUrl}
          mmPerUnit={printScale?.mmPerUnit ?? null}
          previewScale={previewScale}
          bboxSize={displayedSize}
          showDimensions={showDimensions}
          fits={fit?.fits ?? true}
          onSize={onSize}
          onError={() => setError({ modelUrl, message: 'The model could not be loaded.' })}
        />
        {modelUrl && displayedSize && showDimensions && (
          <div
            aria-label="Live model dimensions"
            className="pointer-events-none absolute bottom-4 left-4 flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-1.5 text-[11px] tabular-nums text-zinc-200 backdrop-blur-sm"
          >
            <span><span className="font-semibold text-red-400">W</span> {formatMm(displayedSize.width)} mm</span>
            <span><span className="font-semibold text-blue-400">D</span> {formatMm(displayedSize.depth)} mm</span>
            <span><span className="font-semibold text-emerald-400">H</span> {formatMm(displayedSize.height)} mm</span>
          </div>
        )}
        {!modelUrl && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
            <p className="text-sm font-medium text-zinc-300">No model to print</p>
            <p className="max-w-xs text-xs text-zinc-500">Generate or open a mesh, or pick one from the Library on the left.</p>
            <button type="button" onClick={() => navigate('generate')} className="pointer-events-auto mt-1 text-xs font-medium text-accent-light hover:text-violet-300">
              Go to Generate
            </button>
          </div>
        )}
        {modelUrl && (
          <p className="pointer-events-none absolute bottom-4 right-4 text-xs text-zinc-600">Drag to rotate • Scroll to zoom</p>
        )}
      </div>
    </div>
  )
}
