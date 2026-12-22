import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import axios from 'axios'
import { useAppStore } from '@shared/stores/appStore'
import { useExtensionsStore } from '@shared/stores/extensionsStore'
import { useNavStore } from '@shared/stores/navStore'
import type { AnyExtension } from '@shared/types/electron.d'
import {
  evaluateSystemStatus,
  nodeRequiresWeights,
  type DiskSpaceInfo,
  type GpuMemoryInfo,
  type ProblemAction,
  type StatusMetric,
  type StatusTone,
  type SystemGpuInfo,
  type SystemMemoryInfo,
} from './systemStatus'

const HEALTH_TIMEOUT_MS = 4000

const TONE_DOT: Record<StatusTone, string> = {
  ok:      'bg-emerald-400',
  warn:    'bg-amber-400',
  error:   'bg-red-400',
  neutral: 'bg-zinc-500',
}

const OVERALL_BADGE: Record<'ok' | 'warn' | 'error' | 'loading', { pill: string; dot: string }> = {
  ok:      { pill: 'bg-emerald-500/10 text-emerald-300', dot: 'bg-emerald-400' },
  warn:    { pill: 'bg-amber-500/10 text-amber-300',     dot: 'bg-amber-400' },
  error:   { pill: 'bg-red-500/10 text-red-300',         dot: 'bg-red-400' },
  loading: { pill: 'bg-zinc-800 text-zinc-400',          dot: 'bg-zinc-400 animate-pulse' },
}

async function countInstalledModels(extensions: readonly AnyExtension[]): Promise<{ installed: number; total: number }> {
  const modelNodes: { fullId: string; needsWeights: boolean }[] = []
  for (const ext of extensions) {
    if (ext.type !== 'model' || ext.corrupted) continue
    for (const node of ext.nodes) {
      modelNodes.push({
        fullId: `${ext.id}/${node.id}`,
        needsWeights: nodeRequiresWeights(node),
      })
    }
  }
  const results = await Promise.all(
    modelNodes.map(async (entry) => {
      if (!entry.needsWeights) return true
      try {
        return await window.electron.model.isDownloaded(entry.fullId)
      } catch {
        return false
      }
    }),
  )
  return {
    installed: results.filter(Boolean).length,
    total: modelNodes.length,
  }
}

function MetricTile({ metric }: { metric: StatusMetric }): JSX.Element {
  return (
    <div className="min-w-0 rounded-xl border border-zinc-800/80 bg-zinc-950/40 px-3 py-2.5">
      <div className="flex items-center gap-1.5">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT[metric.tone]}`} aria-hidden="true" />
        <span className="truncate text-[10.5px] font-medium uppercase tracking-wide text-zinc-500">{metric.label}</span>
      </div>
      <p className="mt-1 truncate text-[12.5px] font-medium text-zinc-100" title={metric.value}>
        {metric.value}
      </p>
      {metric.detail && (
        <p className="mt-0.5 truncate text-[11px] text-zinc-500" title={metric.detail}>
          {metric.detail}
        </p>
      )}
    </div>
  )
}

export default function SystemStatusCard(): JSX.Element {
  const backendStatus = useAppStore((s) => s.backendStatus)
  const backendError  = useAppStore((s) => s.backendError)
  const apiUrl        = useAppStore((s) => s.apiUrl)
  const initApp       = useAppStore((s) => s.initApp)

  const modelExtensions   = useExtensionsStore((s) => s.modelExtensions)
  const processExtensions = useExtensionsStore((s) => s.processExtensions)
  const storeLoadErrors   = useExtensionsStore((s) => s.loadErrors)
  const loadExtensions    = useExtensionsStore((s) => s.loadExtensions)

  const navigate = useNavStore((s) => s.navigate)

  const [gpu, setGpu] = useState<SystemGpuInfo | null>(null)
  const [gpuMemory, setGpuMemory] = useState<GpuMemoryInfo | null>(null)
  const [systemMemory, setSystemMemory] = useState<SystemMemoryInfo | null>(null)
  const [modelsDiskSpace, setModelsDiskSpace] = useState<DiskSpaceInfo | null>(null)
  const [backendHealthy, setBackendHealthy] = useState<boolean | null>(null)
  const [apiExtensionErrors, setApiExtensionErrors] = useState<Record<string, string>>({})
  const [installedModelCount, setInstalledModelCount] = useState<number | null>(null)
  const [totalModelCount, setTotalModelCount] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const refreshSeq = useRef(0)

  const allExtensions = useMemo(
    () => [...modelExtensions, ...processExtensions],
    [modelExtensions, processExtensions],
  )

  const extensionErrors = useMemo(
    () => ({ ...storeLoadErrors, ...apiExtensionErrors }),
    [storeLoadErrors, apiExtensionErrors],
  )

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current
    setRefreshing(true)
    try {
      const [gpuInfo, vram, ram, disk] = await Promise.all([
        window.electron.system.gpuInfo().catch(() => ({ accelerator: 'cpu' as const, sm: 0, cudaVersion: 0 })),
        window.electron.system.gpuMemory().catch(() => null),
        window.electron.system.memory().catch(() => null),
        window.electron.system.diskSpace('models').catch(() => null),
      ])
      if (seq !== refreshSeq.current) return
      setGpu(gpuInfo)
      setGpuMemory(vram)
      setSystemMemory(ram)
      setModelsDiskSpace(disk)

      await loadExtensions()
      if (seq !== refreshSeq.current) return
      const currentExts = [
        ...useExtensionsStore.getState().modelExtensions,
        ...useExtensionsStore.getState().processExtensions,
      ]
      const { installed, total } = await countInstalledModels(currentExts)
      if (seq !== refreshSeq.current) return
      setInstalledModelCount(installed)
      setTotalModelCount(total)

      if (apiUrl && backendStatus === 'ready') {
        const [healthRes, errorsRes] = await Promise.allSettled([
          axios.get(`${apiUrl}/health`, { timeout: HEALTH_TIMEOUT_MS }),
          axios.get<Record<string, string>>(`${apiUrl}/extensions/errors`, { timeout: HEALTH_TIMEOUT_MS }),
        ])
        if (seq !== refreshSeq.current) return
        setBackendHealthy(healthRes.status === 'fulfilled')
        if (errorsRes.status === 'fulfilled' && errorsRes.value.data && typeof errorsRes.value.data === 'object') {
          setApiExtensionErrors(errorsRes.value.data)
        } else {
          setApiExtensionErrors({})
        }
      } else {
        setBackendHealthy(null)
        setApiExtensionErrors({})
      }
    } finally {
      if (seq === refreshSeq.current) setRefreshing(false)
    }
  }, [apiUrl, backendStatus, loadExtensions])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const report = useMemo(() => evaluateSystemStatus({
    gpu,
    gpuMemory,
    systemMemory,
    backendStatus,
    backendError,
    backendHealthy,
    extensions: allExtensions,
    extensionErrors,
    installedModelCount,
    totalModelCount,
    modelsDiskSpace,
  }), [
    gpu,
    gpuMemory,
    systemMemory,
    backendStatus,
    backendError,
    backendHealthy,
    allExtensions,
    extensionErrors,
    installedModelCount,
    totalModelCount,
    modelsDiskSpace,
  ])

  const handleAction = (action: ProblemAction) => {
    if (action.kind === 'restart-backend') {
      void initApp()
      return
    }
    navigate(action.page, action.params)
  }

  const badge = OVERALL_BADGE[report.overall]

  return (
    <section aria-label="System status" className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[13px] font-semibold text-zinc-200">System status</h2>
          <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${badge.pill}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} aria-hidden="true" />
            {report.headline}
          </span>
        </div>
        <button
          type="button"
          onClick={() => { void refresh() }}
          disabled={refreshing}
          aria-label="Refresh system status"
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-zinc-500 transition-colors hover:bg-zinc-800/70 hover:text-zinc-200 disabled:opacity-40"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={refreshing ? 'animate-spin' : ''}
          >
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
          Refresh
        </button>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {report.metrics.map((metric) => (
          <MetricTile key={metric.id} metric={metric} />
        ))}
      </div>

      {report.problems.length > 0 && (
        <ul className="mt-3 flex flex-col gap-2 border-t border-zinc-800/80 pt-3">
          {report.problems.map((problem) => {
            const isError = problem.severity === 'error'
            return (
              <li
                key={problem.id}
                className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 ${
                  isError
                    ? 'border-red-500/25 bg-red-500/[0.07]'
                    : 'border-amber-500/25 bg-amber-500/[0.07]'
                }`}
              >
                <div className="min-w-0">
                  <p className={`text-[12px] font-medium ${isError ? 'text-red-200' : 'text-amber-200'}`}>
                    {problem.title}
                  </p>
                  {problem.detail && (
                    <p className="mt-0.5 truncate text-[11px] text-zinc-400" title={problem.detail}>
                      {problem.detail}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => handleAction(problem.action)}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    isError
                      ? 'bg-red-500/20 text-red-100 hover:bg-red-500/30'
                      : 'bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                  }`}
                >
                  {problem.action.label}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
