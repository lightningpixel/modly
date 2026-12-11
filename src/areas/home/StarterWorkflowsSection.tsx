import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAppStore } from '@shared/stores/appStore'
import { useExtensionsStore } from '@shared/stores/extensionsStore'
import { useNavStore } from '@shared/stores/navStore'
import { useWorkflowsStore } from '@shared/stores/workflowsStore'
import type { AnyExtension } from '@shared/types/electron.d'
import {
  STARTER_WORKFLOWS,
  copyAndOpenStarterWorkflow,
  evaluateStarterReadiness,
  nodeRequiresWeights,
  type RecommendedExtension,
  type StarterReadiness,
  type StarterWorkflowTemplate,
} from './starterWorkflows'

function installStepLabel(step: string, percent?: number, message?: string): string {
  if (step === 'downloading') return percent != null ? `Downloading… ${Math.round(percent)}%` : 'Downloading…'
  if (step === 'extracting') return 'Extracting…'
  if (step === 'validating') return 'Validating…'
  if (step === 'setting_up') return message ?? 'Setting up environment…'
  if (step === 'done') return 'Installed'
  return 'Installing…'
}

interface InstallModalProps {
  starter: StarterWorkflowTemplate
  readiness: StarterReadiness
  onUseNow: () => void
  onClose: () => void
  onOpenExtensions: (extensionId?: string) => void
  onInstalled: (extensionId?: string) => Promise<void>
}

function InstallStarterModal({
  starter,
  readiness,
  onUseNow,
  onClose,
  onOpenExtensions,
  onInstalled,
}: InstallModalProps): JSX.Element {
  const installFromGitHub = useExtensionsStore((s) => s.installFromGitHub)
  const reloadExtensions = useExtensionsStore((s) => s.reload)
  const installProgress = useExtensionsStore((s) => s.installProgress)
  const installError = useExtensionsStore((s) => s.installError)
  const clearInstallState = useExtensionsStore((s) => s.clearInstallState)

  const [installingId, setInstallingId] = useState<string | null>(null)
  const [installedExtId, setInstalledExtId] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  const isInstalling = installingId !== null
    || (installProgress !== null && installProgress.step !== 'done' && installProgress.step !== 'error')

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isInstalling) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isInstalling, onClose])

  useEffect(() => {
    return () => { clearInstallState() }
  }, [clearInstallState])

  async function handleInstallRecommended(ext: RecommendedExtension) {
    if (isInstalling) return
    setLocalError(null)
    setInstallingId(ext.id)
    try {
      const result = await installFromGitHub(ext.githubUrl)
      if (!result.success) {
        setLocalError(result.error ?? `Could not install ${ext.name}.`)
        return
      }
      const nextId = (result as { extensionId?: string }).extensionId
      if (nextId) setInstalledExtId(nextId)
      await onInstalled(nextId)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setInstallingId(null)
    }
  }

  async function handleReload() {
    if (reloading || isInstalling) return
    setLocalError(null)
    setReloading(true)
    try {
      await reloadExtensions()
      await onInstalled()
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setReloading(false)
    }
  }

  const missingModelSlot = readiness.missing.find((req) => req.kind === 'model-slot')
  const missingNamedExts = readiness.missing.filter((req) => req.kind === 'extension')
  const activeError = localError ?? installError
  const boundModel = Object.values(readiness.selectedCandidates)[0]

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !isInstalling) onClose()
      }}
    >
      <div className="absolute inset-0 bg-zinc-950/75 backdrop-blur-sm animate-fade-in" />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="starter-install-title"
        className="relative w-full max-w-lg overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-800 px-6 py-5">
          <div>
            <h2 id="starter-install-title" className="text-base font-semibold text-zinc-100">
              {readiness.ready ? `${starter.name} is ready` : `Extension required for ${starter.name}`}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-400">
              {readiness.ready
                ? 'All required extensions are now installed. You can open this starter right away.'
                : 'Install the missing extension below before opening this workflow so every node connects cleanly.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isInstalling}
            aria-label="Close"
            className="rounded-lg p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex flex-col gap-4 px-6 py-5">
          {readiness.ready ? (
            <div className="flex flex-col gap-3 rounded-xl border border-emerald-800/40 bg-emerald-950/25 p-4">
              <div className="flex items-center gap-2 text-emerald-300">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                <span className="text-xs font-medium">
                  Ready to use{boundModel ? ` with ${boundModel.displayName}` : ''}
                </span>
              </div>
              {readiness.needsModelWeights && boundModel && (
                <p className="text-[11.5px] leading-relaxed text-zinc-400">
                  Remember to download the model weights for{' '}
                  <span className="font-medium text-zinc-200">{boundModel.extensionName}</span>{' '}
                  on the Extensions page before running your first generation.
                </p>
              )}
            </div>
          ) : (
            <>
              {missingModelSlot && missingModelSlot.kind === 'model-slot' && (
                <div className="flex flex-col gap-2.5">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                    Choose an official {missingModelSlot.label} extension
                  </p>
                  <div className="flex flex-col gap-2">
                    {missingModelSlot.recommended.map((ext) => {
                      const thisInstalling = installingId === ext.id
                      return (
                        <div
                          key={ext.id}
                          className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/50 px-3.5 py-3"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold text-zinc-100">{ext.name}</p>
                            <p className="mt-0.5 text-[11px] text-zinc-500">{ext.description}</p>
                          </div>
                          <button
                            type="button"
                            disabled={isInstalling}
                            onClick={() => { void handleInstallRecommended(ext) }}
                            className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {thisInstalling ? 'Installing…' : 'Install'}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {missingNamedExts.length > 0 && (
                <div className="flex flex-col gap-2 rounded-xl border border-amber-800/40 bg-amber-950/20 p-3.5">
                  <p className="text-xs font-medium text-amber-200">
                    Missing workflow extensions:
                  </p>
                  <ul className="list-disc space-y-1 pl-4 text-[11.5px] text-zinc-300">
                    {missingNamedExts.map((req) => (
                      <li key={req.kind === 'extension' ? req.fullNodeId : req.nodeId}>
                        {req.label}{' '}
                        {req.kind === 'extension' && (
                          <span className="font-mono text-[10.5px] text-zinc-500">({req.fullNodeId})</span>
                        )}
                      </li>
                    ))}
                  </ul>
                  <div>
                    <button
                      type="button"
                      onClick={() => { void handleReload() }}
                      disabled={reloading || isInstalling}
                      className="mt-1 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-zinc-700 disabled:opacity-50"
                    >
                      {reloading ? 'Reloading…' : 'Reload extensions'}
                    </button>
                  </div>
                </div>
              )}

              {isInstalling && installProgress && (
                <div className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-3">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-300">
                    <span className="flex items-center gap-2 truncate">
                      <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-accent/40 border-t-accent" />
                      <span className="truncate">
                        {installStepLabel(installProgress.step, installProgress.percent, installProgress.message)}
                      </span>
                    </span>
                    {installProgress.step === 'setting_up' && (
                      <span className="shrink-0 text-[10px] text-zinc-500">May take a few minutes</span>
                    )}
                  </div>
                  {installProgress.step === 'downloading' && (
                    <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
                      <div
                        className="h-full rounded-full bg-accent transition-all duration-300"
                        style={{ width: `${installProgress.percent ?? 0}%` }}
                      />
                    </div>
                  )}
                </div>
              )}

              {activeError && (
                <div className="rounded-xl border border-red-800/40 bg-red-950/30 px-3.5 py-2.5 text-[11.5px] text-red-300">
                  {activeError}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-zinc-800 px-6 py-4">
          <button
            type="button"
            disabled={isInstalling}
            onClick={() => onOpenExtensions(installedExtId ?? boundModel?.extensionId)}
            className="text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-200 disabled:opacity-40"
          >
            {readiness.ready && readiness.needsModelWeights
              ? 'Download weights in Extensions'
              : 'Open Extensions page'}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isInstalling}
              onClick={onClose}
              className="rounded-lg border border-zinc-700/70 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-700 disabled:opacity-40"
            >
              Close
            </button>
            {readiness.ready && (
              <button
                type="button"
                onClick={onUseNow}
                className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-accent-dark"
              >
                Use starter
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export default function StarterWorkflowsSection(): JSX.Element {
  const navigate = useNavStore((s) => s.navigate)
  const openExtension = useNavStore((s) => s.openExtension)
  const showToast = useAppStore((s) => s.showToast)
  const showError = useAppStore((s) => s.showError)

  const modelExtensions = useExtensionsStore((s) => s.modelExtensions)
  const processExtensions = useExtensionsStore((s) => s.processExtensions)
  const installedWeightVariants = useExtensionsStore((s) => s.installedWeightVariants)
  const loadExtensions = useExtensionsStore((s) => s.loadExtensions)

  const workflows = useWorkflowsStore((s) => s.workflows)
  const loadWorkflows = useWorkflowsStore((s) => s.load)
  const saveWorkflow = useWorkflowsStore((s) => s.save)
  const openWorkflow = useWorkflowsStore((s) => s.openWorkflow)

  const [extensionsLoaded, setExtensionsLoaded] = useState(false)
  const [downloadedModelIds, setDownloadedModelIds] = useState<Set<string>>(() => new Set())
  const [selectedModels, setSelectedModels] = useState<Record<string, Record<string, string>>>({})
  const [busyStarterId, setBusyStarterId] = useState<string | null>(null)
  const [installModalStarterId, setInstallModalStarterId] = useState<string | null>(null)
  const downloadCheckSeq = useRef(0)

  const allExtensions: AnyExtension[] = useMemo(
    () => [...modelExtensions, ...processExtensions],
    [modelExtensions, processExtensions],
  )

  const refreshDownloadedModels = useCallback(async (exts: readonly AnyExtension[]) => {
    const seq = ++downloadCheckSeq.current
    const checks: Promise<string | null>[] = []
    for (const ext of exts) {
      if (ext.type !== 'model' || ext.corrupted) continue
      for (const node of ext.nodes) {
        if (!nodeRequiresWeights(node)) continue
        const fullId = `${ext.id}/${node.id}`
        checks.push(
          window.electron.model.isDownloaded(fullId)
            .then((ok) => (ok ? fullId : null))
            .catch(() => null),
        )
      }
    }
    const resolved = await Promise.all(checks)
    if (seq !== downloadCheckSeq.current) return
    setDownloadedModelIds(new Set(resolved.filter((id): id is string => id !== null)))
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([loadExtensions(), loadWorkflows()])
      .then(async () => {
        const state = useExtensionsStore.getState()
        await refreshDownloadedModels([...state.modelExtensions, ...state.processExtensions])
      })
      .finally(() => {
        if (active) setExtensionsLoaded(true)
      })
    return () => { active = false }
  }, [loadExtensions, loadWorkflows, refreshDownloadedModels])

  const readinessByStarter = useMemo(() => {
    const map = new Map<string, StarterReadiness>()
    for (const starter of STARTER_WORKFLOWS) {
      map.set(
        starter.id,
        evaluateStarterReadiness(starter, allExtensions, {
          downloadedModelIds,
          selectedBindings: selectedModels[starter.id],
        }),
      )
    }
    return map
  }, [allExtensions, downloadedModelIds, selectedModels])

  async function handleUseStarter(starter: StarterWorkflowTemplate) {
    if (busyStarterId) return
    const readiness = readinessByStarter.get(starter.id)
    if (!readiness || !readiness.ready) {
      setInstallModalStarterId(starter.id)
      return
    }

    setBusyStarterId(starter.id)
    try {
      const outcome = await copyAndOpenStarterWorkflow(
        starter,
        allExtensions,
        {
          saveWorkflow,
          openWorkflow,
          openInGenerate: () => navigate('generate'),
        },
        {
          existingWorkflows: workflows,
          downloadedModelIds,
          selectedBindings: selectedModels[starter.id],
          installedWeightVariants,
        },
      )

      if (outcome.status === 'missing-extensions') {
        setInstallModalStarterId(starter.id)
        return
      }
      if (outcome.status === 'save-failed') {
        showError(outcome.error)
        return
      }

      setInstallModalStarterId(null)
      if (outcome.readiness.needsModelWeights) {
        showToast(`Created "${outcome.workflow.name}" — download model weights in Extensions before generating.`)
      } else {
        showToast(`Created "${outcome.workflow.name}" — drop an image to generate.`)
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyStarterId(null)
    }
  }

  const activeModalStarter = installModalStarterId
    ? STARTER_WORKFLOWS.find((starter) => starter.id === installModalStarterId) ?? null
    : null
  const activeModalReadiness = activeModalStarter
    ? readinessByStarter.get(activeModalStarter.id) ?? null
    : null

  return (
    <section>
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="text-[13px] font-semibold text-zinc-200">Starter workflows</h2>
        <button
          type="button"
          onClick={() => navigate('workflows')}
          className="text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-200"
        >
          All workflows
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STARTER_WORKFLOWS.map((starter) => {
          const readiness = readinessByStarter.get(starter.id)
          const isReady = extensionsLoaded && Boolean(readiness?.ready)
          const missing = extensionsLoaded ? (readiness?.missing ?? []) : []
          const primarySlot = starter.modelSlots?.[0]
          const candidates = primarySlot ? (readiness?.slotCandidates[primarySlot.nodeId] ?? []) : []
          const selectedCandidate = primarySlot ? readiness?.selectedCandidates[primarySlot.nodeId] : undefined
          const isBusy = busyStarterId === starter.id

          return (
            <div
              key={starter.id}
              className="flex flex-col justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 transition-colors hover:border-zinc-700/90"
            >
              <div className="flex flex-col gap-2.5">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-[13px] font-semibold leading-snug text-zinc-100">{starter.name}</h3>
                  {extensionsLoaded && !isReady && (
                    <span className="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                      Setup needed
                    </span>
                  )}
                </div>

                <p className="text-[11.5px] leading-relaxed text-zinc-400">{starter.summary}</p>

                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  {starter.steps.map((step, index) => (
                    <span key={`${starter.id}-${step}-${index}`} className="inline-flex items-center gap-1">
                      <span className="rounded-md bg-zinc-800/80 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
                        {step}
                      </span>
                      {index < starter.steps.length - 1 && (
                        <span className="text-[10px] text-zinc-600" aria-hidden="true">→</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-2.5 border-t border-zinc-800/70 pt-3">
                {extensionsLoaded && isReady && primarySlot && candidates.length > 1 && (
                  <label className="flex items-center gap-2">
                    <span className="shrink-0 text-[10.5px] text-zinc-500">Model</span>
                    <select
                      value={selectedCandidate?.fullId ?? ''}
                      onChange={(event) => {
                        const value = event.target.value
                        setSelectedModels((prev) => ({
                          ...prev,
                          [starter.id]: { ...(prev[starter.id] ?? {}), [primarySlot.nodeId]: value },
                        }))
                      }}
                      className="min-w-0 flex-1 rounded-md border border-zinc-700/80 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 focus:border-accent/60 focus:outline-none"
                    >
                      {candidates.map((candidate) => (
                        <option key={candidate.fullId} value={candidate.fullId}>
                          {candidate.displayName}{candidate.weightsReady ? '' : ' (weights needed)'}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {extensionsLoaded && isReady && candidates.length === 1 && selectedCandidate && (
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="truncate text-zinc-500" title={selectedCandidate.displayName}>
                      Model: <span className="text-zinc-300">{selectedCandidate.displayName}</span>
                    </span>
                    {!selectedCandidate.weightsReady && (
                      <button
                        type="button"
                        onClick={() => openExtension(selectedCandidate.extensionId)}
                        className="shrink-0 text-[10.5px] font-medium text-amber-400 hover:text-amber-300 hover:underline"
                      >
                        Download weights
                      </button>
                    )}
                  </div>
                )}

                {extensionsLoaded && !isReady && missing.length > 0 && (
                  <p className="text-[11px] text-amber-300/90">
                    {missing[0].kind === 'model-slot'
                      ? `Requires ${missing[0].label} extension.`
                      : `Requires ${missing[0].label}.`}
                  </p>
                )}

                <button
                  type="button"
                  disabled={!extensionsLoaded || isBusy}
                  onClick={() => { void handleUseStarter(starter) }}
                  className={`w-full rounded-lg px-3 py-2 text-xs font-semibold transition-colors disabled:cursor-wait disabled:opacity-50 ${
                    isReady
                      ? 'bg-accent text-white hover:bg-accent-dark'
                      : 'border border-zinc-700 bg-zinc-800/80 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800'
                  }`}
                >
                  {isBusy ? 'Opening…' : !extensionsLoaded ? 'Checking…' : isReady ? 'Use' : 'Use · Install extension'}
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {activeModalStarter && activeModalReadiness && (
        <InstallStarterModal
          starter={activeModalStarter}
          readiness={activeModalReadiness}
          onUseNow={() => { void handleUseStarter(activeModalStarter) }}
          onClose={() => setInstallModalStarterId(null)}
          onOpenExtensions={(extensionId) => {
            setInstallModalStarterId(null)
            if (extensionId) openExtension(extensionId)
            else navigate('models')
          }}
          onInstalled={async () => {
            await loadExtensions()
            const state = useExtensionsStore.getState()
            await refreshDownloadedModels([...state.modelExtensions, ...state.processExtensions])
          }}
        />
      )}
    </section>
  )
}
