// Pure data helpers for the Queue's Run detail panel (T-K4):
// - parses Electron session logs (logger.ts format) and slices the lines for a run
// - resolves structured errors and extension crash reports (with fallback for older records)
// - merges peak RAM/VRAM across a workflow run and its child generations
// - formats a paste-ready bug report for the "Copy report" button

import type {
  ExtensionCrashReport,
  RunErrorDetail,
  RunKind,
  RunResourceUsage,
  RunStatus,
  RunStep,
} from '../../shared/types/runs'
import { formatDuration, runElapsedSeconds, type QueueRow } from './queueModel'

export type LogSource = 'runtime.log' | 'errors.log' | 'modly.log'

export interface ParsedLogEntry {
  timestampIso: string
  timestampSec: number
  level:        string
  message:      string
  source:       LogSource
}

export interface RunLogWindow {
  id:        string
  createdAt: number
  startedAt: number | null
  endedAt:   number | null
}

export interface RunLogExtract {
  lines:     ParsedLogEntry[]
  truncated: number
}

export interface GpuReportInfo {
  accelerator: 'cuda' | 'rocm' | 'mps' | 'cpu'
  sm:          number
  cudaVersion: number
  gfxTarget?:  string
}

export interface MemoryReportInfo {
  total:     number
  used:      number
  available: number
  name?:     string
}

export interface BugReportInput {
  row:           QueueRow
  children?:     readonly QueueRow[]
  appVersion?:   string
  platform?:     string
  arch?:         string
  gpu?:          GpuReportInfo | null
  gpuMemory?:    MemoryReportInfo | null
  systemMemory?: MemoryReportInfo | null
  logs?:         readonly ParsedLogEntry[]
  nowSec?:       number
}

const LOG_HEADER_RE = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\]\s+\[([A-Z]+)\]\s?(.*)$/
const SESSION_ID_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})$/
const DEATH_HEAD_RE = /^\[([^\]]+)\]\s+Subprocess died ([^(.]+?)(?:\s+\(exit code ([^)]+)\))?\.$/
const EXCEPTION_LINE_RE = /^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception)):\s*(.+)$/
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|api[_-]?key|authorization|bearer)/i

const GIB = 1024 ** 3
const MIB = 1024 ** 2

// ─── Formatting ───────────────────────────────────────────────────────────────

export function formatMemoryBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GB`
  return `${Math.round(bytes / MIB)} MB`
}

export function formatGpuSummary(
  gpu: GpuReportInfo | null | undefined,
  gpuMemory: MemoryReportInfo | null | undefined,
  systemMemory: MemoryReportInfo | null | undefined,
): string {
  if (!gpu) {
    if (gpuMemory?.name) {
      return gpuMemory.total > 0
        ? `${gpuMemory.name} (${formatMemoryBytes(gpuMemory.total)} VRAM)`
        : gpuMemory.name
    }
    return 'Unknown'
  }
  if (gpu.accelerator === 'cuda') {
    const name = gpuMemory?.name || 'NVIDIA GPU'
    const bits: string[] = []
    if (gpuMemory && gpuMemory.total > 0) bits.push(`${formatMemoryBytes(gpuMemory.total)} VRAM`)
    if (gpu.cudaVersion > 0) bits.push(`CUDA ${(gpu.cudaVersion / 10).toFixed(1)}`)
    if (gpu.sm > 0) bits.push(`SM ${gpu.sm}`)
    return bits.length > 0 ? `${name} (${bits.join(', ')})` : name
  }
  if (gpu.accelerator === 'rocm') {
    const bits: string[] = ['ROCm']
    if (gpu.gfxTarget) bits.unshift(gpu.gfxTarget)
    if (gpuMemory && gpuMemory.total > 0) bits.push(`${formatMemoryBytes(gpuMemory.total)} VRAM`)
    return `AMD GPU (${bits.join(', ')})`
  }
  if (gpu.accelerator === 'mps') {
    return systemMemory && systemMemory.total > 0
      ? `Apple Silicon (MPS, ${formatMemoryBytes(systemMemory.total)} unified)`
      : 'Apple Silicon (MPS)'
  }
  return 'CPU only (no GPU detected)'
}

// ─── Session log parsing & slicing ────────────────────────────────────────────

/**
 * Parses lines written by `electron/main/logger.ts`:
 * `[2026-12-09T18:33:17.123Z] [RUNTIME] message`.
 * Un-prefixed continuation lines (e.g. Python tracebacks) attach to the previous entry.
 */
export function parseSessionLogs(content: string, source: LogSource): ParsedLogEntry[] {
  if (!content) return []
  const entries: ParsedLogEntry[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const match = LOG_HEADER_RE.exec(rawLine)
    if (match) {
      const timestampIso = match[1]
      const timestampSec = Date.parse(timestampIso) / 1000
      if (!Number.isFinite(timestampSec)) continue
      entries.push({
        timestampIso,
        timestampSec,
        level: match[2],
        message: match[3],
        source,
      })
    } else if (rawLine.length > 0 && entries.length > 0) {
      entries[entries.length - 1].message += `\n${rawLine}`
    }
  }
  return entries
}

/**
 * Archive folder names are UTC timestamps written when the NEXT session starts
 * (`archiveCurrentSession()` in `electron/main/logger.ts`), so a run at `T`
 * belongs to the earliest archived session whose timestamp is `>= T`.
 */
export function pickArchivedSession(
  runTimestampSec: number,
  archivedSessions: readonly string[],
): string | null {
  let best: { id: string; sec: number } | null = null
  for (const id of archivedSessions) {
    const match = SESSION_ID_RE.exec(id)
    if (!match) continue
    const sec = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`) / 1000
    if (!Number.isFinite(sec) || sec < runTimestampSec) continue
    if (!best || sec < best.sec) best = { id, sec }
  }
  return best?.id ?? null
}

/**
 * Extracts the session log lines that belong to a run: entries inside its
 * `[start - padBeforeSec, end + padAfterSec]` window or mentioning `run.id`.
 * Deduplicates entries mirrored from `runtime.log` into `errors.log`.
 */
export function extractRunLogs(
  logsByFile: Readonly<Record<string, string>>,
  window: RunLogWindow,
  options: { padBeforeSec?: number; padAfterSec?: number; maxLines?: number; nowSec?: number } = {},
): RunLogExtract {
  const padBefore = options.padBeforeSec ?? 2
  const padAfter  = options.padAfterSec ?? 3
  const maxLines  = options.maxLines ?? 200
  const nowSec    = options.nowSec ?? Date.now() / 1000

  const start = (window.startedAt ?? window.createdAt) - padBefore
  const end   = (window.endedAt ?? nowSec) + padAfter

  const sources: LogSource[] = ['runtime.log', 'errors.log', 'modly.log']
  const combined: ParsedLogEntry[] = []
  const seen = new Set<string>()

  for (const source of sources) {
    const content = logsByFile[source]
    if (!content) continue
    for (const entry of parseSessionLogs(content, source)) {
      const inWindow = entry.timestampSec >= start && entry.timestampSec <= end
      const mentionsId = Boolean(window.id) && entry.message.includes(window.id)
      if (!inWindow && !mentionsId) continue
      const key = `${entry.timestampIso}|${entry.level}|${entry.message}`
      if (seen.has(key)) continue
      seen.add(key)
      combined.push(entry)
    }
  }

  combined.sort((a, b) => a.timestampSec - b.timestampSec)

  if (combined.length > maxLines) {
    const truncated = combined.length - maxLines
    return { lines: combined.slice(truncated), truncated }
  }
  return { lines: combined, truncated: 0 }
}

// ─── Structured errors & extension crash reports ──────────────────────────────

export function findFailingStep(steps: readonly RunStep[]): RunStep | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].status === 'error' || steps[i].status === 'interrupted') {
      return steps[i]
    }
  }
  return null
}

/**
 * Returns the structured error for a run, falling back cleanly to parsing the
 * raw `error` string and `steps` on records saved before T-K4.
 */
export function resolveErrorDetail(
  row: Pick<QueueRow, 'status' | 'error' | 'errorDetail' | 'steps'>,
): RunErrorDetail | null {
  const failingStep = findFailingStep(row.steps)?.name ?? null
  if (row.errorDetail) {
    return {
      ...row.errorDetail,
      step: row.errorDetail.step ?? failingStep,
    }
  }
  const raw = row.error?.trim()
  if (!raw) return null

  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const isTraceback = raw.includes('Traceback (most recent call last):')
  if (isTraceback) {
    const lastLine = lines[lines.length - 1] ?? raw
    const exMatch = EXCEPTION_LINE_RE.exec(lastLine)
    return {
      type: exMatch ? exMatch[1] : null,
      message: exMatch ? exMatch[2] : lastLine,
      step: failingStep,
      traceback: raw,
    }
  }

  const firstLine = lines[0] ?? raw
  const exMatch = EXCEPTION_LINE_RE.exec(firstLine)
  return {
    type: exMatch ? exMatch[1] : null,
    message: exMatch ? exMatch[2] : firstLine,
    step: failingStep,
    traceback: lines.length > 1 ? raw : null,
  }
}

/**
 * Returns the extension crash report for a run, falling back to parsing legacy
 * `subprocess_death.describe_death` error text when present.
 */
export function resolveCrashReport(
  row: Pick<QueueRow, 'error' | 'crashReport'>,
): ExtensionCrashReport | null {
  if (row.crashReport) return row.crashReport
  const raw = row.error?.trim()
  if (!raw) return null

  const blocks = raw.split(/\n\n+/)
  const headMatch = DEATH_HEAD_RE.exec(blocks[0]?.trim() ?? '')
  if (!headMatch) return null

  let likelyCause: string | null = null
  const stderrTail: string[] = []
  for (const block of blocks.slice(1)) {
    if (block.startsWith('Likely cause: ')) {
      likelyCause = block.slice('Likely cause: '.length).trim()
    } else if (block.startsWith('Last output from the extension:\n')) {
      const tailBlock = block.slice('Last output from the extension:\n'.length)
      for (const line of tailBlock.split('\n')) {
        stderrTail.push(line.startsWith('  ') ? line.slice(2) : line)
      }
    }
  }

  return {
    model_id: headMatch[1],
    phase: headMatch[2].trim(),
    exit_code: headMatch[3] ?? null,
    likely_cause: likelyCause,
    stderr_tail: stderrTail,
  }
}

// ─── Peak resource aggregation ────────────────────────────────────────────────

export function aggregateResourceUsage(
  row: Pick<QueueRow, 'resourceUsage'>,
  children: readonly Pick<QueueRow, 'resourceUsage'>[] = [],
): RunResourceUsage | null {
  const ramValues: number[] = []
  const vramValues: number[] = []
  const collect = (usage: RunResourceUsage | null | undefined) => {
    if (!usage) return
    if (typeof usage.peak_ram_bytes === 'number' && Number.isFinite(usage.peak_ram_bytes)) {
      ramValues.push(usage.peak_ram_bytes)
    }
    if (typeof usage.peak_vram_bytes === 'number' && Number.isFinite(usage.peak_vram_bytes)) {
      vramValues.push(usage.peak_vram_bytes)
    }
  }
  collect(row.resourceUsage)
  for (const child of children) collect(child.resourceUsage)
  if (ramValues.length === 0 && vramValues.length === 0) return null
  return {
    peak_ram_bytes: ramValues.length > 0 ? Math.max(...ramValues) : null,
    peak_vram_bytes: vramValues.length > 0 ? Math.max(...vramValues) : null,
  }
}

// ─── Bug report formatting ("Copy report") ────────────────────────────────────

export function sanitizeForReport(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeForReport)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[redacted]' : sanitizeForReport(val)
    }
    return out
  }
  return value
}

function kindLabel(kind: RunKind): string {
  if (kind === 'mesh_op') return 'Mesh edit'
  if (kind === 'workflow') return 'Workflow'
  return 'Generation'
}

function statusLabel(status: RunStatus): string {
  if (status === 'pending') return 'Queued'
  if (status === 'error') return 'Failed'
  return status[0].toUpperCase() + status.slice(1)
}

/**
 * Produces a paste-ready Markdown report containing everything needed to file a
 * bug report without opening the raw log files: app version, OS, GPU/VRAM,
 * model/workflow, params, failing step, error, crash report, and log tail.
 */
export function formatBugReport(input: BugReportInput): string {
  const { row, children = [], logs = [] } = input
  const nowSec = input.nowSec ?? Date.now() / 1000
  const errorDetail = resolveErrorDetail(row)
  const crashReport = resolveCrashReport(row)
  const usage = aggregateResourceUsage(row, children)

  const appLine = [
    input.appVersion ? `Modly ${input.appVersion}` : 'Modly',
    input.platform && input.arch ? `(${input.platform}/${input.arch})` : input.platform ? `(${input.platform})` : '',
  ].filter(Boolean).join(' ')

  const gpuLine = formatGpuSummary(input.gpu, input.gpuMemory, input.systemMemory)
  const modelLine = row.modelId
    ? `${row.name} (\`${row.modelId}\`)`
    : row.opId
      ? `${row.name} (\`${row.opId}\`)`
      : row.name

  const duration = formatDuration(runElapsedSeconds(row, nowSec))

  const lines: string[] = [
    '### Modly Run Report',
    '',
    `- **App:** ${appLine}`,
    `- **GPU:** ${gpuLine}`,
    `- **Run:** ${row.name} (${kindLabel(row.kind)}, \`${row.id}\`)`,
    `- **Model / Target:** ${modelLine}`,
    `- **Status:** ${statusLabel(row.status)} (${duration})`,
  ]

  if (errorDetail?.step) {
    lines.push(`- **Failing step:** ${errorDetail.step}`)
  }
  if (usage) {
    const bits: string[] = []
    if (usage.peak_vram_bytes != null) bits.push(`Peak VRAM ${formatMemoryBytes(usage.peak_vram_bytes)}`)
    if (usage.peak_ram_bytes != null) bits.push(`Peak RAM ${formatMemoryBytes(usage.peak_ram_bytes)}`)
    if (bits.length > 0) lines.push(`- **Resources:** ${bits.join(' · ')}`)
  }

  if (row.params && Object.keys(row.params).length > 0) {
    lines.push('', '#### Parameters', '```json', JSON.stringify(sanitizeForReport(row.params), null, 2), '```')
  }

  if (row.steps.length > 0) {
    lines.push('', '#### Steps')
    row.steps.forEach((step, idx) => {
      const dur = formatDuration(runElapsedSeconds({ startedAt: step.started_at, endedAt: step.ended_at ?? null }, nowSec))
      const marker = step.status === 'error' ? ' ← failed' : ''
      lines.push(`${idx + 1}. ${step.name} — ${statusLabel(step.status)} (${dur})${marker}`)
    })
  }

  if (errorDetail) {
    lines.push('', '#### Error')
    const headline = errorDetail.type ? `${errorDetail.type}: ${errorDetail.message}` : errorDetail.message
    lines.push(headline)
    if (errorDetail.traceback && errorDetail.traceback.trim() !== headline.trim()) {
      lines.push('```', errorDetail.traceback.trim(), '```')
    }
  }

  if (crashReport) {
    lines.push('', '#### Extension Crash Report')
    lines.push(`- **Extension:** \`${crashReport.model_id}\``)
    lines.push(`- **Phase:** ${crashReport.phase}`)
    if (crashReport.exit_code) lines.push(`- **Exit code:** \`${crashReport.exit_code}\``)
    if (crashReport.likely_cause) lines.push(`- **Likely cause:** ${crashReport.likely_cause}`)
    if (crashReport.stderr_tail.length > 0) {
      lines.push('```', ...crashReport.stderr_tail, '```')
    }
  }

  if (logs.length > 0) {
    const tail = logs.slice(-40)
    lines.push('', '#### Run Logs')
    lines.push('```')
    for (const entry of tail) {
      lines.push(`[${entry.timestampIso}] [${entry.level}] ${entry.message}`)
    }
    lines.push('```')
  }

  return lines.join('\n')
}
