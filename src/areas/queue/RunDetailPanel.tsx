import { useCallback, useEffect, useMemo, useState } from 'react'
import axios from 'axios'
import type { RunRecord, RunStatus } from '@shared/types/runs'
import {
  formatDuration,
  isFinishedStatus,
  rowFromRecord,
  runElapsedSeconds,
  type ModelNameResolver,
  type QueueRow,
} from './queueModel'
import {
  aggregateResourceUsage,
  extractRunLogs,
  formatBugReport,
  formatMemoryBytes,
  pickArchivedSession,
  resolveCrashReport,
  resolveErrorDetail,
  sanitizeForReport,
  type ParsedLogEntry,
} from './runDetail'

const LIVE_POLL_MS = 2000

const STATUS_STYLES: Record<RunStatus | 'paused', { label: string; className: string }> = {
  pending:     { label: 'Queued',      className: 'bg-zinc-800 text-zinc-300' },
  running:     { label: 'Running',     className: 'bg-accent/15 text-accent-light' },
  paused:      { label: 'Waiting',     className: 'bg-amber-500/10 text-amber-300' },
  done:        { label: 'Done',        className: 'bg-emerald-500/10 text-emerald-300' },
  error:       { label: 'Failed',      className: 'bg-red-500/10 text-red-300' },
  cancelled:   { label: 'Cancelled',   className: 'bg-zinc-800 text-zinc-400' },
  interrupted: { label: 'Interrupted', className: 'bg-amber-500/10 text-amber-300' },
}

function StatusBadge({ status, paused = false }: { status: RunStatus; paused?: boolean }): JSX.Element {
  const style = STATUS_STYLES[paused && status === 'running' ? 'paused' : status]
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${style.className}`}>
      {status === 'running' && !paused && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" />}
      {style.label}
    </span>
  )
}

function logLevelClass(level: string): string {
  if (level === 'ERROR') return 'text-red-300'
  if (level === 'WARN') return 'text-amber-300'
  if (level === 'RUNTIME') return 'text-zinc-300'
  return 'text-zinc-400'
}

function formatLogTime(iso: string): string {
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(iso)
  return match ? match[1] : iso
}

export interface RunDetailPanelProps {
  row:           QueueRow
  backLabel:     string
  onBack:        () => void
  onSelectChild: (child: QueueRow) => void
  renderOutputActions: (row: QueueRow) => JSX.Element | null
  apiUrl:        string
  resolveModel:  ModelNameResolver
  now:           number
}

export default function RunDetailPanel({
  row,
  backLabel,
  onBack,
  onSelectChild,
  renderOutputActions,
  apiUrl,
  resolveModel,
  now,
}: RunDetailPanelProps): JSX.Element {
  const [fetchedRecord, setFetchedRecord] = useState<RunRecord | null>(null)
  const [childRecords, setChildRecords] = useState<RunRecord[]>([])
  const [childrenLoaded, setChildrenLoaded] = useState(row.kind !== 'workflow')
  const [logs, setLogs] = useState<ParsedLogEntry[]>([])
  const [logsTruncated, setLogsTruncated] = useState(0)
  const [logSession, setLogSession] = useState<string | null>(null)
  const [logsLoading, setLogsLoading] = useState(true)
  const [copied, setCopied] = useState(false)
  const [copying, setCopying] = useState(false)

  // Prefer live row while running; once finished, merge in the full persisted record if fetched.
  const activeRow = useMemo(() => {
    if (!fetchedRecord || fetchedRecord.id !== row.id) return row
    const persisted = rowFromRecord(fetchedRecord, resolveModel)
    if (row.live && !isFinishedStatus(row.status)) {
      return {
        ...persisted,
        ...row,
        resourceUsage: aggregateResourceUsage(row, [persisted]),
      }
    }
    return persisted
  }, [row, fetchedRecord, resolveModel])

  const childRows = useMemo(
    () => childRecords.map((record) => rowFromRecord(record, resolveModel)),
    [childRecords, resolveModel],
  )

  const live = !isFinishedStatus(activeRow.status)

  // Fetch full persisted record (and workflow children when applicable).
  useEffect(() => {
    if (!apiUrl) return
    let alive = true
    const fetchDetail = async () => {
      try {
        const { data } = await axios.get<RunRecord>(`${apiUrl}/workflow-runs/${encodeURIComponent(row.id)}/record`)
        if (alive) setFetchedRecord(data)
      } catch {
        // Keep the row passed from the list if the backend has no record yet (e.g. brand-new live workflow).
      }
      if (row.kind === 'workflow') {
        try {
          const { data } = await axios.get<{ runs: RunRecord[] }>(
            `${apiUrl}/workflow-runs/${encodeURIComponent(row.id)}/children`,
          )
          if (alive) {
            setChildRecords(data.runs)
            setChildrenLoaded(true)
          }
        } catch {
          if (alive) setChildrenLoaded(true)
        }
      }
    }
    setFetchedRecord(null)
    setChildRecords([])
    setChildrenLoaded(row.kind !== 'workflow')
    void fetchDetail()
    if (!live) return () => { alive = false }
    const timer = setInterval(() => { void fetchDetail() }, LIVE_POLL_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [apiUrl, row.id, row.kind, live])

  const loadRunLogs = useCallback(async () => {
    setLogsLoading(true)
    try {
      const windowSpec = {
        id: activeRow.id,
        createdAt: activeRow.createdAt,
        startedAt: activeRow.startedAt,
        endedAt: activeRow.endedAt,
      }
      const currentLogs = await window.electron.log.readAll()
      let extracted = extractRunLogs(currentLogs, windowSpec)
      let matchedSession: string | null = null

      if (extracted.lines.length === 0) {
        const archived = await window.electron.log.listSessions().catch(() => [] as string[])
        const candidate = pickArchivedSession(activeRow.startedAt ?? activeRow.createdAt, archived)
        if (candidate) {
          const archivedLogs = await window.electron.log.readAll(candidate)
          const archivedExtract = extractRunLogs(archivedLogs, windowSpec)
          if (archivedExtract.lines.length > 0) {
            extracted = archivedExtract
            matchedSession = candidate
          }
        }
      }

      setLogs(extracted.lines)
      setLogsTruncated(extracted.truncated)
      setLogSession(matchedSession)
    } catch {
      setLogs([])
      setLogsTruncated(0)
      setLogSession(null)
    } finally {
      setLogsLoading(false)
    }
  }, [activeRow.id, activeRow.createdAt, activeRow.startedAt, activeRow.endedAt])

  useEffect(() => {
    void loadRunLogs()
  }, [loadRunLogs])

  const errorDetail = useMemo(() => resolveErrorDetail(activeRow), [activeRow])
  const crashReport = useMemo(() => resolveCrashReport(activeRow), [activeRow])
  const resourceUsage = useMemo(
    () => aggregateResourceUsage(activeRow, childRows),
    [activeRow, childRows],
  )

  const handleCopyReport = async () => {
    if (copying) return
    setCopying(true)
    try {
      const [info, gpu, gpuMemory, systemMemory] = await Promise.all([
        window.electron.app.info().catch(() => null),
        window.electron.system.gpuInfo().catch(() => null),
        window.electron.system.gpuMemory().catch(() => null),
        window.electron.system.memory().catch(() => null),
      ])
      const text = formatBugReport({
        row: activeRow,
        children: childRows,
        appVersion: info?.version,
        platform: info?.platform,
        arch: info?.arch,
        gpu,
        gpuMemory,
        systemMemory,
        logs,
        nowSec: now,
      })
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard writes can fail if the window loses focus mid-copy.
    } finally {
      setCopying(false)
    }
  }

  const totalDuration = formatDuration(runElapsedSeconds(activeRow, now))
  const hasParams = activeRow.params && Object.keys(activeRow.params).length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
            {backLabel}
          </button>
          <span className="h-3.5 w-px shrink-0 bg-zinc-800" aria-hidden="true" />
          <p className="truncate text-[12px] font-semibold text-zinc-100" title={activeRow.name}>
            {activeRow.name}
          </p>
          <StatusBadge status={activeRow.status} paused={activeRow.paused} />
        </div>

        <button
          type="button"
          onClick={() => { void handleCopyReport() }}
          disabled={copying}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-700/70 bg-zinc-800/80 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-700/80 disabled:opacity-50"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          {copied ? 'Copied!' : 'Copy report'}
        </button>
      </div>

      {/* Scrollable body */}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3">
        {/* Output actions & metadata */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
          <span className="truncate font-mono text-[10.5px]">
            {activeRow.modelId ?? activeRow.opId ?? activeRow.id}
          </span>
          {isFinishedStatus(activeRow.status) && renderOutputActions(activeRow)}
        </div>

        {/* Structured Error */}
        {errorDetail && (
          <section className="rounded-lg border border-red-500/30 bg-red-500/[0.08] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[10.5px] font-semibold uppercase tracking-wide text-red-300">Error</span>
              {errorDetail.step && (
                <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10.5px] font-medium text-red-200">
                  Failed step: {errorDetail.step}
                </span>
              )}
              {errorDetail.type && (
                <span className="font-mono text-[10.5px] text-red-300/80">{errorDetail.type}</span>
              )}
            </div>
            <p className="mt-1.5 break-words text-[12px] text-red-100 select-text">{errorDetail.message}</p>
            {errorDetail.traceback && errorDetail.traceback.trim() !== errorDetail.message.trim() && (
              <details className="mt-2">
                <summary className="cursor-pointer text-[11px] font-medium text-red-300/90 hover:text-red-200">
                  Show traceback
                </summary>
                <pre className="mt-1.5 max-h-40 overflow-auto rounded-md border border-red-500/20 bg-zinc-950/70 p-2 font-mono text-[10.5px] leading-relaxed text-red-200/90 whitespace-pre-wrap break-words select-text">
                  {errorDetail.traceback}
                </pre>
              </details>
            )}
          </section>
        )}

        {/* Extension Crash Report */}
        {crashReport && (
          <section className="rounded-lg border border-amber-500/30 bg-amber-500/[0.07] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10.5px] font-semibold uppercase tracking-wide text-amber-300">
                Extension crash report
              </span>
              {crashReport.exit_code && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                  exit {crashReport.exit_code}
                </span>
              )}
            </div>
            <p className="mt-1 text-[11px] text-zinc-400">
              <span className="font-mono text-zinc-300">{crashReport.model_id}</span> died {crashReport.phase}.
            </p>
            {crashReport.likely_cause && (
              <p className="mt-1.5 text-[12px] text-amber-100 select-text">
                <strong className="font-medium text-amber-200">Likely cause:</strong> {crashReport.likely_cause}
              </p>
            )}
            {crashReport.stderr_tail.length > 0 && (
              <pre className="mt-2 max-h-36 overflow-auto rounded-md border border-amber-500/20 bg-zinc-950/70 p-2 font-mono text-[10.5px] leading-relaxed text-zinc-300 whitespace-pre-wrap break-words select-text">
                {crashReport.stderr_tail.join('\n')}
              </pre>
            )}
          </section>
        )}

        {/* Resource Usage & Duration */}
        <section className="grid grid-cols-3 gap-2">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wide text-zinc-500">Duration</p>
            <p className="mt-0.5 font-mono text-[12.5px] font-medium tabular-nums text-zinc-100">{totalDuration}</p>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wide text-zinc-500">Peak VRAM</p>
            <p className="mt-0.5 font-mono text-[12.5px] font-medium tabular-nums text-zinc-100">
              {formatMemoryBytes(resourceUsage?.peak_vram_bytes)}
            </p>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-2">
            <p className="text-[10px] font-medium uppercase tracking-wide text-zinc-500">Peak RAM</p>
            <p className="mt-0.5 font-mono text-[12.5px] font-medium tabular-nums text-zinc-100">
              {formatMemoryBytes(resourceUsage?.peak_ram_bytes)}
            </p>
          </div>
        </section>

        {/* Per-step durations */}
        <section>
          <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-zinc-500">
            Steps ({activeRow.steps.length})
          </p>
          {activeRow.steps.length === 0 ? (
            <p className="text-[11px] text-zinc-500">No steps recorded.</p>
          ) : (
            <ol className="flex flex-col gap-1">
              {activeRow.steps.map((step, index) => {
                const failedStep = step.status === 'error'
                return (
                  <li
                    key={`${step.node_id ?? step.name}-${index}`}
                    className={`flex items-center gap-2 rounded-md px-2 py-1 text-[11px] ${
                      failedStep ? 'border border-red-500/25 bg-red-500/[0.08]' : 'bg-zinc-900/50'
                    }`}
                  >
                    <span className="w-4 shrink-0 text-right font-mono text-zinc-600">{index + 1}</span>
                    <span className={`min-w-0 flex-1 truncate ${failedStep ? 'font-medium text-red-200' : 'text-zinc-300'}`}>
                      {step.name}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-zinc-400">
                      {formatDuration(runElapsedSeconds({ startedAt: step.started_at, endedAt: step.ended_at ?? null }, now))}
                    </span>
                    <StatusBadge status={step.status} />
                  </li>
                )
              })}
            </ol>
          )}
        </section>

        {/* Child generations (for workflow runs) */}
        {activeRow.kind === 'workflow' && (
          <section>
            <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-zinc-500">
              Generations
            </p>
            {!childrenLoaded ? (
              <p className="text-[11px] text-zinc-500">Loading generations…</p>
            ) : childRows.length === 0 ? (
              <p className="text-[11px] text-zinc-500">No model generations in this run.</p>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {childRows.map((child) => (
                  <li
                    key={child.id}
                    onClick={() => onSelectChild(child)}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-1.5 text-[11px] transition-colors hover:border-zinc-700 hover:bg-zinc-900"
                  >
                    <span className="min-w-0 flex-1 truncate text-zinc-200">{child.name}</span>
                    {child.resourceUsage?.peak_vram_bytes != null && (
                      <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                        {formatMemoryBytes(child.resourceUsage.peak_vram_bytes)} VRAM
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-zinc-500">
                      {formatDuration(runElapsedSeconds(child, now))}
                    </span>
                    <StatusBadge status={child.status} />
                    {renderOutputActions(child)}
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        {/* Run logs from session logs */}
        <section>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <p className="text-[10.5px] font-semibold uppercase tracking-wide text-zinc-500">
                Run logs ({logs.length})
              </p>
              {logSession && (
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[9.5px] text-zinc-400">
                  archived
                </span>
              )}
              {logsTruncated > 0 && (
                <span className="text-[10px] text-zinc-500">+{logsTruncated} earlier omitted</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => { void loadRunLogs() }}
              disabled={logsLoading}
              className="text-[10.5px] font-medium text-zinc-500 transition-colors hover:text-zinc-200 disabled:opacity-40"
            >
              {logsLoading ? 'Loading…' : 'Refresh'}
            </button>
          </div>
          {logsLoading ? (
            <p className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-4 text-center text-[11px] text-zinc-500">
              Loading session logs…
            </p>
          ) : logs.length === 0 ? (
            <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-3 text-[11px] text-zinc-500">
              No session log lines recorded for this run window.
            </p>
          ) : (
            <div className="max-h-48 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/70 p-2.5 font-mono text-[10.5px] leading-relaxed select-text">
              {logs.map((entry, idx) => (
                <div key={`${entry.timestampIso}-${idx}`} className="whitespace-pre-wrap break-words">
                  <span className="text-zinc-600">{formatLogTime(entry.timestampIso)}</span>{' '}
                  <span className={logLevelClass(entry.level)}>[{entry.level}]</span>{' '}
                  <span className="text-zinc-300">{entry.message}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Parameters */}
        {hasParams && (
          <details className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2">
            <summary className="cursor-pointer text-[10.5px] font-semibold uppercase tracking-wide text-zinc-400 hover:text-zinc-200">
              Parameters
            </summary>
            <pre className="mt-2 max-h-36 overflow-auto font-mono text-[10.5px] leading-relaxed text-zinc-400 whitespace-pre-wrap break-words select-text">
              {JSON.stringify(sanitizeForReport(activeRow.params), null, 2)}
            </pre>
          </details>
        )}
      </div>
    </div>
  )
}
