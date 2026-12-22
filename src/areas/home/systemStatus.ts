// Pure readiness model for the Home page's System Status card (T-L2).
// Combines detected GPU/VRAM, backend reachability, installed extensions and
// models, extension load errors (GET /extensions/errors), and free disk space
// in the models directory into structured status rows and actionable problems.

import type { Page } from '../../shared/pages/pageRegistry'
import type { PageParams } from '../../shared/stores/navStore'

export type Accelerator = 'cuda' | 'rocm' | 'mps' | 'cpu'
export type BackendState = 'not_started' | 'starting' | 'ready' | 'error'
export type StatusTone = 'ok' | 'warn' | 'error' | 'neutral'

export interface SystemGpuInfo {
  accelerator: Accelerator
  sm:          number
  cudaVersion: number
  gfxTarget?:  string
}

export interface GpuMemoryInfo {
  total:     number
  used:      number
  available: number
  name:      string
}

export interface SystemMemoryInfo {
  total:     number
  used:      number
  available: number
}

export interface DiskSpaceInfo {
  path:  string
  free:  number
  total: number
}

export interface ExtensionNodeSummary {
  id:               string
  hfRepo?:          string
  hasModelSources?: boolean
  weightGroups?:    readonly string[]
}

export interface ExtensionSummary {
  id:             string
  name:           string
  type:           'model' | 'process'
  corrupted?:     boolean
  manifestError?: 'missing' | 'invalid' | 'incomplete'
  nodes:          readonly ExtensionNodeSummary[]
}

export interface SystemStatusSnapshot {
  gpu:                 SystemGpuInfo | null
  gpuMemory:           GpuMemoryInfo | null
  systemMemory:        SystemMemoryInfo | null
  backendStatus:       BackendState
  backendError:        string | null
  /** Live GET /health result while backendStatus === 'ready'; null while unchecked. */
  backendHealthy:      boolean | null
  extensions:          readonly ExtensionSummary[]
  /** Merged extension errors from GET /extensions/errors and renderer store. */
  extensionErrors:     Readonly<Record<string, string>>
  /** Model nodes ready to run (weights downloaded, or no managed weights); null while loading. */
  installedModelCount: number | null
  /** Total model nodes declared by non-corrupted model extensions. */
  totalModelCount:     number
  modelsDiskSpace:     DiskSpaceInfo | null
}

export interface StatusMetric {
  id:      'gpu' | 'backend' | 'models' | 'disk'
  label:   string
  value:   string
  detail?: string
  tone:    StatusTone
}

export type ProblemAction =
  | { kind: 'navigate'; page: Page; params?: PageParams; label: string }
  | { kind: 'restart-backend'; label: string }

export interface SystemStatusProblem {
  id:       string
  severity: 'error' | 'warning'
  title:    string
  detail?:  string
  action:   ProblemAction
}

export interface SystemStatusReport {
  overall:  'ok' | 'warn' | 'error' | 'loading'
  headline: string
  metrics:  StatusMetric[]
  problems: SystemStatusProblem[]
}

/** 5 GiB threshold below which downloading typical 3D model weights is likely to fail. */
export const LOW_DISK_SPACE_BYTES = 5 * 1024 ** 3

const GIB = 1024 ** 3
const TIB = 1024 ** 4
const MIB = 1024 ** 2

/** Formats byte counts into readable binary units ("16.0 GB", "1.2 TB", "640 MB"). */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes >= TIB) return `${(bytes / TIB).toFixed(1)} TB`
  if (bytes >= GIB) {
    const gb = bytes / GIB
    return `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)} GB`
  }
  return `${Math.max(1, Math.round(bytes / MIB))} MB`
}

function firstLine(text: string | null | undefined): string | undefined {
  if (!text) return undefined
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
  if (!line) return undefined
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}

function corruptedReason(kind?: 'missing' | 'invalid' | 'incomplete'): string {
  if (kind === 'missing') return 'Extension manifest is missing.'
  if (kind === 'invalid') return 'Extension manifest could not be parsed.'
  if (kind === 'incomplete') return 'Extension installation did not finish.'
  return 'Extension files are corrupted.'
}

export function formatGpuMetric(
  gpu: SystemGpuInfo | null,
  gpuMemory: GpuMemoryInfo | null,
  systemMemory: SystemMemoryInfo | null,
): StatusMetric {
  if (!gpu) {
    return { id: 'gpu', label: 'GPU & VRAM', value: 'Checking…', tone: 'neutral' }
  }
  if (gpu.accelerator === 'cuda') {
    const name = gpuMemory?.name || 'NVIDIA GPU'
    const bits: string[] = []
    if (gpuMemory && gpuMemory.total > 0) bits.push(`${formatStorageBytes(gpuMemory.total)} VRAM`)
    if (gpu.cudaVersion > 0) bits.push(`CUDA ${(gpu.cudaVersion / 10).toFixed(1)}`)
    return {
      id: 'gpu',
      label: 'GPU & VRAM',
      value: name,
      detail: bits.join(' · ') || 'CUDA',
      tone: 'ok',
    }
  }
  if (gpu.accelerator === 'rocm') {
    const value = gpu.gfxTarget ? `AMD GPU (${gpu.gfxTarget})` : 'AMD GPU'
    const detail = gpuMemory && gpuMemory.total > 0
      ? `${formatStorageBytes(gpuMemory.total)} VRAM · ROCm`
      : 'ROCm'
    return { id: 'gpu', label: 'GPU & VRAM', value, detail, tone: 'ok' }
  }
  if (gpu.accelerator === 'mps') {
    return {
      id: 'gpu',
      label: 'GPU & VRAM',
      value: 'Apple Silicon (MPS)',
      detail: systemMemory && systemMemory.total > 0
        ? `${formatStorageBytes(systemMemory.total)} unified`
        : 'Metal',
      tone: 'ok',
    }
  }
  return {
    id: 'gpu',
    label: 'GPU & VRAM',
    value: 'No GPU detected',
    detail: 'CPU only',
    tone: 'warn',
  }
}

export function nodeRequiresWeights(node: ExtensionNodeSummary): boolean {
  return Boolean(node.hfRepo || node.hasModelSources || (node.weightGroups && node.weightGroups.length > 0))
}

export function evaluateSystemStatus(snapshot: SystemStatusSnapshot): SystemStatusReport {
  const problems: SystemStatusProblem[] = []

  // 1. GPU & VRAM
  const gpuMetric = formatGpuMetric(snapshot.gpu, snapshot.gpuMemory, snapshot.systemMemory)
  if (snapshot.gpu && snapshot.gpu.accelerator === 'cpu') {
    problems.push({
      id: 'no-gpu',
      severity: 'warning',
      title: 'No GPU detected',
      detail: 'Generation will run on CPU and may be slow or unsupported by some models.',
      action: { kind: 'navigate', page: 'settings', params: { section: 'logs' }, label: 'View logs' },
    })
  }

  // 2. Backend
  const backendDown = snapshot.backendStatus === 'error'
    || snapshot.backendStatus === 'not_started'
    || (snapshot.backendStatus === 'ready' && snapshot.backendHealthy === false)
  let backendMetric: StatusMetric
  if (snapshot.backendStatus === 'starting') {
    backendMetric = { id: 'backend', label: 'Backend', value: 'Starting…', detail: 'Local API', tone: 'neutral' }
  } else if (backendDown) {
    backendMetric = {
      id: 'backend',
      label: 'Backend',
      value: 'Down',
      detail: firstLine(snapshot.backendError) ?? 'Not responding',
      tone: 'error',
    }
    problems.push({
      id: 'backend-down',
      severity: 'error',
      title: 'Backend is down',
      detail: firstLine(snapshot.backendError) ?? 'The local generation server is not running.',
      action: { kind: 'restart-backend', label: 'Restart backend' },
    })
  } else {
    backendMetric = { id: 'backend', label: 'Backend', value: 'Running', detail: 'Healthy', tone: 'ok' }
  }

  // 3. Extensions & Models + extension errors
  const healthyExtensions = snapshot.extensions.filter((e) => !e.corrupted)
  const extById = new Map(snapshot.extensions.map((e) => [e.id, e]))

  // Deduplicate errors by base extension id (GET /extensions/errors may key by "ext" or "ext/node").
  const seenErrorExts = new Set<string>()
  for (const [rawId, rawMsg] of Object.entries(snapshot.extensionErrors)) {
    const extId = rawId.split('/')[0] || rawId
    seenErrorExts.add(extId)
    const ext = extById.get(extId)
    const label = ext?.name || rawId
    problems.push({
      id: `ext-error:${rawId}`,
      severity: 'error',
      title: `Extension error: ${label}`,
      detail: firstLine(rawMsg) ?? 'Extension failed to load.',
      action: { kind: 'navigate', page: 'models', params: { extension: extId }, label: 'Fix in Extensions' },
    })
  }
  for (const ext of snapshot.extensions) {
    if (!ext.corrupted || seenErrorExts.has(ext.id)) continue
    seenErrorExts.add(ext.id)
    problems.push({
      id: `ext-corrupted:${ext.id}`,
      severity: 'error',
      title: `Extension error: ${ext.name || ext.id}`,
      detail: corruptedReason(ext.manifestError),
      action: { kind: 'navigate', page: 'models', params: { extension: ext.id }, label: 'Fix in Extensions' },
    })
  }

  const extCount = healthyExtensions.length
  const extWord = `${extCount} ${extCount === 1 ? 'extension' : 'extensions'}`
  let modelsMetric: StatusMetric
  if (snapshot.installedModelCount === null) {
    modelsMetric = {
      id: 'models',
      label: 'Extensions & Models',
      value: 'Checking…',
      detail: extCount > 0 ? extWord : undefined,
      tone: 'neutral',
    }
  } else if (snapshot.installedModelCount === 0) {
    modelsMetric = {
      id: 'models',
      label: 'Extensions & Models',
      value: 'No model installed',
      detail: extWord,
      tone: 'error',
    }
    problems.push({
      id: 'no-model',
      severity: 'error',
      title: 'No model installed',
      detail: snapshot.totalModelCount > 0
        ? 'Download model weights to start generating 3D assets.'
        : 'Install a model extension and download its weights to start generating.',
      action: { kind: 'navigate', page: 'models', label: 'Open Extensions' },
    })
  } else {
    const modelCount = snapshot.installedModelCount
    const modelWord = `${modelCount} ${modelCount === 1 ? 'model' : 'models'} ready`
    const errorCount = seenErrorExts.size
    modelsMetric = {
      id: 'models',
      label: 'Extensions & Models',
      value: modelWord,
      detail: errorCount > 0
        ? `${extWord} · ${errorCount} with errors`
        : extWord,
      tone: errorCount > 0 ? 'error' : 'ok',
    }
  }

  // 4. Free disk space in the models directory
  let diskMetric: StatusMetric
  if (!snapshot.modelsDiskSpace) {
    diskMetric = { id: 'disk', label: 'Models Storage', value: 'Unavailable', tone: 'neutral' }
  } else {
    const low = snapshot.modelsDiskSpace.free < LOW_DISK_SPACE_BYTES
    diskMetric = {
      id: 'disk',
      label: 'Models Storage',
      value: `${formatStorageBytes(snapshot.modelsDiskSpace.free)} free`,
      detail: `of ${formatStorageBytes(snapshot.modelsDiskSpace.total)}`,
      tone: low ? 'warn' : 'ok',
    }
    if (low) {
      problems.push({
        id: 'low-disk',
        severity: 'warning',
        title: 'Low disk space in models directory',
        detail: `Only ${formatStorageBytes(snapshot.modelsDiskSpace.free)} free in ${snapshot.modelsDiskSpace.path}.`,
        action: { kind: 'navigate', page: 'settings', params: { section: 'storage' }, label: 'Storage settings' },
      })
    }
  }

  // Order errors before warnings so the most blocking issues appear first.
  problems.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))

  const hasErrors = problems.some((p) => p.severity === 'error')
  const hasWarnings = problems.some((p) => p.severity === 'warning')
  const stillLoading = !hasErrors && (
    snapshot.backendStatus === 'starting'
    || (snapshot.gpu === null && snapshot.installedModelCount === null)
  )

  let overall: SystemStatusReport['overall']
  let headline: string
  if (hasErrors) {
    const count = problems.filter((p) => p.severity === 'error').length
    overall = 'error'
    headline = count === 1 ? '1 issue needs attention' : `${count} issues need attention`
  } else if (stillLoading) {
    overall = 'loading'
    headline = snapshot.backendStatus === 'starting' ? 'Starting backend…' : 'Checking system…'
  } else if (hasWarnings) {
    const count = problems.length
    overall = 'warn'
    headline = count === 1 ? 'Ready with 1 warning' : `Ready with ${count} warnings`
  } else {
    overall = 'ok'
    headline = 'Ready to generate'
  }

  return {
    overall,
    headline,
    metrics: [gpuMetric, backendMetric, modelsMetric, diskMetric],
    problems,
  }
}
