import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ReactFlowProvider,
  useNodesState, useEdgesState, useReactFlow,
  type Node as FlowNode, type Edge as FlowEdge,
} from '@xyflow/react'
// ReactFlowProvider wraps EmbeddedCanvas so useReactFlow() works in param rows
import { useWorkflowsStore }   from '@shared/stores/workflowsStore'
import { useAppStore }         from '@shared/stores/appStore'
import { useExtensionsStore }  from '@shared/stores/extensionsStore'
import { useNavStore }         from '@shared/stores/navStore'
import { useWorkflowRunStore } from '@areas/workflows/workflowRunStore'
import { useWaitButton } from '@areas/workflows/useWaitButton'
import { buildAllWorkflowExtensions, getWorkflowExtension } from '@areas/workflows/mockExtensions'
import { validateWorkflowPreflight } from '@areas/workflows/preflight'
import { SUPPORTED_IMAGE_TYPES, saveImageToWorkspace, takePastedImage, useImageHandoff } from '@shared/utils/imageInput'
import type { WorkflowExtension } from '@areas/workflows/mockExtensions'
import type { Workflow, WFNode, WFEdge, ParamSchema } from '@shared/types/electron.d'
import { PICKER_LABELS, openParamPicker, resolvePickerIntent } from '@shared/utils/paramPicker'
import { FloatInput, IntInput, PickerIcon } from '@shared/components/ui'
import { isMissingWeightVariant, withWeightVariantAvailability } from '@shared/utils/weightVariants'
import { createImageTo3DWorkflow, IMAGE_TO_3D_IMAGE_NODE, IMAGE_TO_3D_MODEL_NAME, IMAGE_TO_3D_WORKFLOW_ID } from '../imageTo3DWorkflow'
import { readImageParams, useImageTo3DSetup, useStarterImage } from '../useImageTo3D'
import { usePanelWorkflow } from '../panelWorkflowStore'

// ─── Constants ────────────────────────────────────────────────────────────────

const TYPE_COLOR: Record<string, string> = {
  image: '#38bdf8',
  mesh:  '#a78bfa',
  text:  '#fbbf24',
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function topoSortNodes(nodes: Workflow['nodes'], edges: Workflow['edges']): WFNode[] {
  const nodeMap  = new Map(nodes.map((n) => [n.id, n]))
  const inDegree = new Map(nodes.map((n) => [n.id, 0]))
  const adj      = new Map(nodes.map((n) => [n.id, [] as string[]]))
  for (const e of edges) {
    if (!nodeMap.has(e.source) || !nodeMap.has(e.target)) continue
    adj.get(e.source)!.push(e.target)
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1)
  }
  const queue  = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0)
  const result: WFNode[] = []
  while (queue.length > 0) {
    const node = queue.shift()!
    result.push(node)
    for (const neighbor of adj.get(node.id) ?? []) {
      const deg = (inDegree.get(neighbor) ?? 0) - 1
      inDegree.set(neighbor, deg)
      if (deg === 0) queue.push(nodeMap.get(neighbor)!)
    }
  }
  return result
}

// ─── Param field ──────────────────────────────────────────────────────────────

const inputCls = 'w-full bg-zinc-800 border border-zinc-700/80 rounded-md px-2 py-1 text-[11px] text-zinc-200 focus:outline-none focus:border-accent/60'

function ParamField({ param, value, onChange }: {
  param:    ParamSchema
  value:    number | string
  onChange: (v: number | string) => void
}) {
  if (param.type === 'select') {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={inputCls}>
        {param.options?.map((o) => (
          <option key={String(o.value)} value={o.value}>{o.label ?? String(o.value)}</option>
        ))}
      </select>
    )
  }
  if (param.type === 'string') {
    const intent = resolvePickerIntent(param)
    return (
      <div className="flex items-center gap-1">
        <input type="text" value={value as string} placeholder={param.tooltip ?? ''}
          onChange={(e) => onChange(e.target.value)} className={`${inputCls} flex-1`} />
        <button onClick={async () => {
          const p = await openParamPicker(param, window.electron.fs)
          if (p) onChange(p)
        }} title={PICKER_LABELS[intent]} aria-label={PICKER_LABELS[intent]}
          className="shrink-0 flex items-center justify-center w-6 h-6 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-400 hover:text-zinc-200 transition-colors">
          <PickerIcon intent={intent} />
        </button>
      </div>
    )
  }
  if (param.type === 'float') {
    return <FloatInput value={value as number} onChange={(v) => onChange(v)} className={inputCls}
      min={param.min} max={param.max} step={param.step} label={param.label} />
  }
  // int
  return <IntInput value={value as number} onChange={(v) => onChange(v)} className={inputCls} />
}

// ─── Workflow dropdown ────────────────────────────────────────────────────────

function WorkflowDropdown({ workflows, value, onChange }: {
  workflows: Workflow[]
  value:     string | null
  onChange:  (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const selected        = workflows.find((w) => w.id === value)

  if (workflows.length === 0) {
    return (
      <div className="px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-600 text-xs">
        No workflows yet
      </div>
    )
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className={`w-full flex items-center justify-between px-3 py-2 rounded-lg bg-zinc-900 border text-left transition-colors ${open ? 'border-zinc-600' : 'border-zinc-800 hover:border-zinc-700'}`}
      >
        <span className="text-xs font-medium text-zinc-200 truncate">
          {selected?.name ?? 'Select a workflow…'}
        </span>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
          className={`shrink-0 ml-2 text-zinc-500 transition-transform ${open ? 'rotate-180' : ''}`}>
          <polyline points="6 9 12 15 18 9"/>
        </svg>
      </button>

      {open && (
        <div className="absolute top-full mt-1 left-0 right-0 z-50 rounded-lg bg-zinc-900 border border-zinc-700 shadow-xl overflow-hidden">
          {workflows.map((wf, i) => (
            <button key={wf.id} onClick={() => { onChange(wf.id); setOpen(false) }}
              className={`w-full flex items-center gap-2 px-3 py-2 text-left text-xs transition-colors
                ${i > 0 ? 'border-t border-zinc-800' : ''}
                ${wf.id === value ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-800/60'}`}>
              <span className="flex-1 truncate">{wf.name}</span>
              <span className="text-[9px] text-zinc-600 shrink-0">
                {wf.nodes.filter((n) => n.type === 'extensionNode').length} nodes
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Node param rows ──────────────────────────────────────────────────────────
// These components receive nodes + onPatch directly from EmbeddedCanvas
// to avoid relying on the React Flow store (which requires a mounted <ReactFlow>).

type PatchFn = (nodeId: string, patch: Record<string, unknown>) => void

function ImageParamRow({ nodeId, nodes, onPatch, pasteTarget = false, starter = false }: {
  nodeId: string
  nodes: FlowNode[]
  onPatch: PatchFn
  /** Takes images pasted with Ctrl+V (only one row of the panel does). */
  pasteTarget?: boolean
  starter?: boolean
}) {
  const node     = nodes.find((n) => n.id === nodeId)
  const data     = node?.data as { params: Record<string, unknown> } | undefined
  const preview  = data?.params.preview as string | undefined
  const fileName = (data?.params.filePath as string | undefined)?.split(/[\\/]/).pop()
  const showToast = useAppStore((state) => state.showToast)
  const loadRequest = useRef(0)
  const invalidateImage = useCallback(() => { loadRequest.current++ }, [])
  useLayoutEffect(() => invalidateImage, [invalidateImage])

  const loadImage = useCallback(async (
    choosePath: () => string | null | Promise<string | null>,
    pathError = 'Unable to load the selected image',
  ) => {
    const request = ++loadRequest.current
    let message = pathError
    try {
      const path = await choosePath()
      if (!path || request !== loadRequest.current) return
      message = 'Unable to load the selected image'
      const image = await readImageParams(path)
      if (request !== loadRequest.current) return
      onPatch(nodeId, { params: { ...(data?.params ?? {}), ...image } })
    } catch {
      if (request === loadRequest.current) showToast(message)
    }
  }, [nodeId, data?.params, onPatch, showToast])

  const browse = useCallback(() => {
    void loadImage(() => window.electron.fs.selectImage(), 'Unable to open the image picker. Try dropping an image.')
  }, [loadImage])

  // Pasted images need a workspace path before the image node can use them.
  const loadRef = useRef(loadImage)
  loadRef.current = loadImage
  useEffect(() => {
    if (!pasteTarget) return
    const onPaste = (event: ClipboardEvent) => {
      const file = takePastedImage(event)
      if (!file) return
      // Saving can fail for an actionable reason (no workspace, disk error): show it.
      void loadRef.current(() => saveImageToWorkspace(file, 'pasted-image').catch((err: unknown) => {
        showToast(err instanceof Error ? err.message : 'Unable to paste the image')
        return null
      }))
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [pasteTarget, showToast])

  const pendingImage = useImageHandoff((s) => pasteTarget ? s.pendingPath : null)
  useEffect(() => {
    if (!pendingImage) return
    let active = true
    // Consume the handoff after the effect survives Strict Mode's setup replay.
    queueMicrotask(() => {
      if (active) void loadRef.current(() => useImageHandoff.getState().take())
    })
    return () => { active = false }
  }, [pendingImage])

  return (
    <div
      className="flex flex-col gap-1.5"
      onDragOver={(event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        event.preventDefault()
        const file = event.dataTransfer.files[0]
        if (!file || !SUPPORTED_IMAGE_TYPES.has(file.type)) {
          invalidateImage()
          showToast('Choose a PNG, JPG or WEBP image.')
          return
        }
        void loadImage(() => window.electron.fs.getPathForFile(file))
      }}
    >
      <div className="flex items-center gap-1.5">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" strokeWidth="2">
          <rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/>
          <polyline points="21 15 16 10 5 21"/>
        </svg>
        <span className="text-[11px] font-medium text-zinc-300">Image</span>
      </div>
      {preview ? (
        <button type="button" onClick={browse} aria-label={fileName ? `Change image, ${fileName}` : 'Change image'}
          className={`relative w-full ${starter ? 'aspect-[4/3] bg-zinc-950' : 'aspect-square'} rounded-lg overflow-hidden border border-zinc-700 group`}>
          <img src={preview} alt={fileName ?? 'Selected image'} className={`w-full h-full ${starter ? 'object-contain' : 'object-cover'}`} />
          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/50 transition-colors flex items-center justify-center">
            <span className="text-[10px] text-white font-medium opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity">Change…</span>
          </div>
        </button>
      ) : (
        <button type="button" onClick={browse}
          className={`w-full ${starter ? 'aspect-[4/3]' : 'aspect-square'} flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-700 hover:border-sky-500/50 hover:bg-sky-500/5 transition-colors`}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-zinc-600">
            <rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/>
            <polyline points="21 15 16 10 5 21"/>
          </svg>
          <span className="text-xs font-medium text-zinc-300">Choose an image</span>
          {starter && <span className="text-[11px] text-zinc-400">PNG, JPG or WEBP</span>}
          {pasteTarget && <span className="text-[9px] text-zinc-600">or paste with Ctrl+V</span>}
        </button>
      )}
      {starter && fileName && <p className="truncate text-[11px] text-zinc-400" title={fileName}>{fileName}</p>}
    </div>
  )
}

function MeshParamRow({ nodeId, nodes, onPatch }: { nodeId: string; nodes: FlowNode[]; onPatch: PatchFn }) {
  const node     = nodes.find((n) => n.id === nodeId)
  const data     = node?.data as { params: Record<string, unknown> } | undefined
  const source   = (data?.params.source as 'file' | 'current' | undefined) ?? 'file'
  const fileName = data?.params.fileName as string | undefined

  const browse = useCallback(async () => {
    const p = await window.electron.fs.selectMeshFile()
    if (!p) return
    const name = p.split(/[\\/]/).pop() ?? p
    onPatch(nodeId, { params: { ...(data?.params ?? {}), filePath: p, fileName: name, source: 'file' } })
  }, [nodeId, data?.params, onPatch])

  const toggleSource = useCallback(() => {
    const next = source === 'file' ? 'current' : 'file'
    onPatch(nodeId, { params: { ...(data?.params ?? {}), source: next } })
  }, [nodeId, data?.params, source, onPatch])

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" strokeWidth="2">
          <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
        </svg>
        <span className="text-[11px] font-medium text-zinc-300">Load 3D Mesh</span>
      </div>

      {/* Toggle: use current model */}
      <button onClick={toggleSource} className="flex items-center gap-2 w-full text-left">
        <div className={`w-7 h-4 rounded-full relative shrink-0 transition-colors ${source === 'current' ? 'bg-violet-500' : 'bg-zinc-700'}`}>
          <div className={`absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-transform ${source === 'current' ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
        </div>
        <span className="text-[10px] text-zinc-400">Use current model</span>
      </button>

      {source === 'file' ? (
        fileName ? (
          <button onClick={browse}
            className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 transition-colors group">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" strokeWidth="2" className="shrink-0">
              <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
            </svg>
            <span className="text-[10px] text-zinc-300 truncate flex-1 text-left">{fileName}</span>
            <span className="text-[9px] text-zinc-500 group-hover:text-zinc-400 shrink-0">Change…</span>
          </button>
        ) : (
          <button onClick={browse}
            className="w-full flex items-center justify-center gap-2 py-5 rounded-lg border border-dashed border-zinc-700 hover:border-violet-500/50 hover:bg-violet-500/5 transition-colors">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-zinc-600">
              <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>
            </svg>
            <span className="text-[10px] text-zinc-500">Browse mesh…</span>
          </button>
        )
      ) : (
        <div className="px-2.5 py-2 rounded-lg bg-zinc-800/50 border border-zinc-700/40">
          <span className="text-[10px] text-zinc-500">Uses the model currently loaded in the 3D viewer</span>
        </div>
      )}
    </div>
  )
}

function TextParamRow({ nodeId, nodes, onPatch }: { nodeId: string; nodes: FlowNode[]; onPatch: PatchFn }) {
  const node = nodes.find((n) => n.id === nodeId)
  const data = node?.data as { params: Record<string, unknown> } | undefined
  const text = (data?.params.text as string | undefined) ?? ''

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" strokeWidth="2">
          <path d="M17 6.1H3M21 12.1H3M15.1 18H3"/>
        </svg>
        <span className="text-[11px] font-medium text-zinc-300">Text</span>
      </div>
      <textarea
        value={text}
        onChange={(e) => onPatch(nodeId, { params: { ...(data?.params ?? {}), text: e.target.value } })}
        placeholder="Enter text…" rows={3}
        className="w-full bg-zinc-800 border border-zinc-700/80 rounded-md px-2.5 py-2 text-[11px] text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-amber-500/40 resize-none leading-relaxed"
      />
    </div>
  )
}

function WaitParamRow({ nodeId }: { nodeId: string }) {
  const { waitState, canContinue, isRunning, label, buttonClass, onContinue } = useWaitButton(nodeId)

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#71717a" strokeWidth="2">
          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
        </svg>
        <span className="text-[11px] font-medium text-zinc-300">Wait</span>
      </div>
      {waitState ? (
        <button
          onClick={onContinue}
          disabled={!canContinue}
          className={`w-full flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-md border transition-colors text-[11px] font-medium ${buttonClass} ${
            canContinue ? (waitState === 'pending' ? 'animate-pulse' : '') : 'opacity-40 cursor-not-allowed'
          }`}
        >
          {isRunning ? (
            <>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" className="animate-spin">
                <path d="M21 12a9 9 0 1 1-6.219-8.56" />
              </svg>
              Running…
            </>
          ) : (
            <>
              <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="5 3 19 12 5 21 5 3"/>
              </svg>
              {label}
            </>
          )}
        </button>
      ) : (
        <p className="text-[10px] text-zinc-600 italic px-0.5">
          Pauses the workflow until you click Continue.
        </p>
      )}
    </div>
  )
}

function ExtensionParamRow({ nodeId, ext, nodes, onPatch }: { nodeId: string; ext: WorkflowExtension; nodes: FlowNode[]; onPatch: PatchFn }) {
  const [expanded, setExpanded] = useState(true)
  const installedVariants = useExtensionsStore((s) => s.installedWeightVariants[ext.id])
  const openExtension = useNavStore((s) => s.openExtension)
  const node    = nodes.find((n) => n.id === nodeId)
  const data    = node?.data as { enabled: boolean; params: Record<string, unknown> } | undefined
  const enabled = data?.enabled ?? true

  const inputColor  = TYPE_COLOR[ext.input]  ?? '#71717a'
  const outputColor = TYPE_COLOR[ext.output] ?? '#71717a'

  return (
    <div className={`flex flex-col transition-opacity ${enabled ? '' : 'opacity-40'}`}>
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <p className="text-[11px] font-medium text-zinc-200 truncate">{ext.name}</p>
          <div className="flex items-center gap-1 mt-0.5">
            <span className="text-[9px]" style={{ color: inputColor }}>{ext.input}</span>
            <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-zinc-600">
              <line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>
            </svg>
            <span className="text-[9px]" style={{ color: outputColor }}>{ext.output}</span>
          </div>
        </div>

        {/* Toggle enabled */}
        <button onClick={() => onPatch(nodeId, { enabled: !enabled })}
          className="relative shrink-0" style={{ width: 26, height: 15 }}>
          <span className={`absolute inset-0 rounded-full transition-colors ${enabled ? 'bg-accent/70' : 'bg-zinc-700'}`} />
          <span className={`absolute top-[1.5px] w-3 h-3 rounded-full bg-white shadow transition-all ${enabled ? 'left-[11px]' : 'left-[1.5px]'}`} />
        </button>

        {ext.params.length > 0 && (
          <button onClick={() => setExpanded((v) => !v)}
            className="p-0.5 rounded text-zinc-600 hover:text-zinc-400 transition-colors">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"
              className={`transition-transform ${expanded ? 'rotate-180' : ''}`}>
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </button>
        )}
      </div>

      {expanded && ext.params.length > 0 && (
        <div className="mt-2 flex flex-col gap-2">
          {ext.params.map((param) => {
            const val = ((data?.params[param.id] ?? param.default) as number | string)
            return (
              <div key={param.id} className="flex items-center gap-2">
                <label className="text-[10px] text-zinc-500 w-20 shrink-0 truncate">{param.label}</label>
                <div className="flex-1">
                  <ParamField param={withWeightVariantAvailability(param, ext.weightVariants, installedVariants)} value={val}
                    onChange={(v) => onPatch(nodeId, { params: { ...(data?.params ?? {}), [param.id]: v } })} />
                  {/* Offer the install instead of leaving the panel on selection. */}
                  {isMissingWeightVariant(param.id, val, ext.weightVariants, installedVariants) && (
                    <button
                      onClick={() => openExtension(ext.extensionId)}
                      className="mt-1 text-[10px] text-amber-400 hover:text-amber-300 hover:underline"
                    >
                      Not installed — install it
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Embedded canvas ──────────────────────────────────────────────────────────

function EmbeddedCanvas({ workflow, allExtensions }: {
  workflow:      Workflow
  allExtensions: ReturnType<typeof buildAllWorkflowExtensions>
}) {
  const [nodes, setNodes] = useNodesState(workflow.nodes as FlowNode[])
  const [edges, setEdges] = useEdgesState(workflow.edges as FlowEdge[])
  const { updateNodeData }               = useReactFlow()
  const { navigate }                     = useNavStore()
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isStarter = workflow.id === IMAGE_TO_3D_WORKFLOW_ID
  const setup = useImageTo3DSetup('generate', isStarter)
  const [reviewedError, setReviewedError] = useState<string | null>(null)

  // Direct patch into controlled nodes state — no React Flow store dependency
  const patchNode = useCallback<PatchFn>((nodeId, patch) => {
    setNodes((nds) => nds.map((n) =>
      n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n,
    ))
    const params = patch.params as Record<string, unknown> | undefined
    if (!params) return
    if (isStarter && nodeId === IMAGE_TO_3D_IMAGE_NODE && typeof params.filePath === 'string' && typeof params.preview === 'string') {
      useStarterImage.setState({ image: { filePath: params.filePath, preview: params.preview } })
    }
    // Push params live so a paused/looping run uses the latest values on the next node start.
    if (useWorkflowRunStore.getState().activeWorkflowId === workflow.id) {
      useWorkflowRunStore.getState().setLiveNodeParams(nodeId, params)
    }
  }, [isStarter, setNodes, workflow.id])

  // ─── Tab sync ──────────────────────────────────────────────────────────────
  const lastSyncedAtRef = useRef<string>(workflow.updatedAt)
  const didMountRef = useRef(false)

  // Sync local state when Workflows tab saves to the store (Workflows→Generate)
  useEffect(() => {
    if (workflow.updatedAt === lastSyncedAtRef.current) return
    setNodes(workflow.nodes as FlowNode[])
    setEdges(workflow.edges as FlowEdge[])
    lastSyncedAtRef.current = workflow.updatedAt
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on updatedAt only; adding nodes/edges would resync on every local edit
  }, [workflow.updatedAt])

  // Persist to the store and claim the echo so the sync effect above does not
  // treat our own write as an external change. The claim is optimistic — the store
  // is updated before save() resolves — and is rolled back when the write fails, so
  // a failed save never silently replaces the canvas with the last persisted version.
  const saveAndClaim = useCallback((updated: Workflow) => {
    const prevSyncedAt = lastSyncedAtRef.current
    lastSyncedAtRef.current = updated.updatedAt
    void useWorkflowsStore.getState().save(updated).then((res) => {
      if (!res.success) lastSyncedAtRef.current = prevSyncedAt
    })
  }, [])

  // Debounced save to the store when local state changes (Generate→Workflows)
  // No cleanup return — lets the timer fire even if user navigates away
  useEffect(() => {
    if (isStarter) return
    if (!didMountRef.current) { didMountRef.current = true; return }
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      saveAndClaim({
        ...workflow,
        nodes: nodes as WFNode[],
        edges: edges as WFEdge[],
        updatedAt: new Date().toISOString(),
      })
    }, 500)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- debounce on editable state; latest workflow read in the timeout
  }, [nodes, edges])

  const currentMeshUrl = useAppStore((s) => s.currentJob?.outputUrl)
  const showToast = useAppStore((s) => s.showToast)
  const { runState, activeWorkflowId, run, cancel } = useWorkflowRunStore()
  const isRunning = runState.status === 'running' || runState.status === 'paused'
  const runError = activeWorkflowId === workflow.id && runState.status === 'error'
    ? runState.error ?? 'An unexpected error interrupted generation.'
    : null
  const startHasImage = nodes.some((node) => node.id === IMAGE_TO_3D_IMAGE_NODE &&
    Boolean((node.data.params as Record<string, unknown> | undefined)?.filePath))

  // Update AddToScene node when run completes
  useEffect(() => {
    if (activeWorkflowId !== workflow.id || runState.status !== 'done' || !runState.outputUrl) return
    const out = nodes.find((n) => n.type === 'outputNode')
    if (out) updateNodeData(out.id, { params: { outputUrl: runState.outputUrl } })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- react to run completion; nodes/updateNodeData read at that point
  }, [activeWorkflowId, workflow.id, runState.status, runState.outputUrl])

  const preflightIssues = useMemo(() => {
    const wf: Workflow = { ...workflow, nodes: nodes as WFNode[], edges: edges as WFEdge[] }
    return validateWorkflowPreflight(wf, allExtensions, { currentMeshUrl })
  }, [workflow, nodes, edges, allExtensions, currentMeshUrl])

  const firstPreflightIssue = preflightIssues[0]?.message ?? null
  let starterBlocker: { message: string; action?: string; onClick?: () => void; disabled?: boolean } | null = null
  if (isStarter) {
    if (setup.installing) {
      starterBlocker = {
        message: setup.progress?.step === 'setting_up'
          ? `Setting up ${IMAGE_TO_3D_MODEL_NAME}…`
          : `Installing ${IMAGE_TO_3D_MODEL_NAME}…`,
      }
    } else if (setup.checking) {
      starterBlocker = { message: 'Checking model setup…' }
    } else if (setup.needsRepair) {
      starterBlocker = {
        message: setup.repairUnavailable
          ? 'The model files are incomplete. Open model settings for recovery steps.'
          : 'The model setup needs attention. Open its settings to repair it.',
        action: setup.repairUnavailable ? 'Model settings' : 'Repair model',
        onClick: setup.openModel,
      }
    } else if (setup.weightError) {
      starterBlocker = { message: 'Modly couldn’t check the model setup.', action: 'Check again', onClick: () => { void setup.refreshWeights() } }
    } else if (!setup.installed) {
      starterBlocker = {
        message: `Install ${IMAGE_TO_3D_MODEL_NAME} to generate a 3D model.`,
        action: 'Install model', onClick: () => { void setup.install() }, disabled: setup.busy,
      }
    } else if (!setup.weightsReady) {
      starterBlocker = { message: 'Download the model weights once to generate a 3D model.', action: 'Get weights', onClick: setup.openModel }
    } else if (!startHasImage) {
      starterBlocker = { message: 'Choose a PNG, JPG or WEBP image to generate a 3D model.' }
    }
  }
  const setupMessage = starterBlocker?.message ?? firstPreflightIssue

  // Ordered nodes for params list — only those marked showInGenerate
  const sortedNodes = useMemo(
    () => topoSortNodes(nodes as WFNode[], edges as WFEdge[]),
    [nodes, edges],
  )

  const paramNodes = sortedNodes.filter((n) =>
    (n.type === 'imageNode' || n.type === 'textNode' || n.type === 'meshNode' || n.type === 'extensionNode' || n.type === 'waitNode')
    && (n.data as { showInGenerate?: boolean }).showInGenerate === true,
  )

  // Image Studio and clipboard input go to the first pinned image node.
  const pendingImage = useImageHandoff((s) => s.pendingPath)
  const pasteTargetId = paramNodes.find((n) => n.type === 'imageNode')?.id
  useEffect(() => {
    if (!pendingImage || pasteTargetId) return
    useImageHandoff.getState().take()
    showToast('This workflow has no image input. Pick a workflow with one.')
  }, [pendingImage, pasteTargetId, showToast])

  const handleGenerate = useCallback(() => {
    if (setupMessage || isRunning) return
    setReviewedError(null)
    // Persist the edited params so they survive remounts and are the values actually used.
    // Drop the pending debounce — this save supersedes it.
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null }
    const wf: Workflow = {
      ...workflow,
      nodes: nodes as WFNode[],
      edges: edges as WFEdge[],
      updatedAt: new Date().toISOString(),
    }
    if (!isStarter) saveAndClaim(wf)
    void run(wf, allExtensions)
  }, [setupMessage, isRunning, nodes, edges, workflow, isStarter, allExtensions, run, saveAndClaim])

  return (
    <div className="flex flex-col flex-1 min-h-0">

      {/* Params list */}
      <div className="flex-1 overflow-y-auto min-h-0 px-4 py-3 flex flex-col gap-4">
        {paramNodes.map((node, i) => {
          const isLast = i === paramNodes.length - 1
          return (
            <div key={node.id}>
              {node.type === 'imageNode' && <ImageParamRow nodeId={node.id} nodes={nodes} onPatch={patchNode} pasteTarget={node.id === pasteTargetId} starter={isStarter} />}
              {node.type === 'textNode'  && <TextParamRow  nodeId={node.id} nodes={nodes} onPatch={patchNode} />}
              {node.type === 'meshNode'  && <MeshParamRow  nodeId={node.id} nodes={nodes} onPatch={patchNode} />}
              {node.type === 'waitNode'  && <WaitParamRow  nodeId={node.id} />}
              {node.type === 'extensionNode' && (() => {
                const ext = getWorkflowExtension(node.data.extensionId ?? '', allExtensions)
                return ext ? <ExtensionParamRow nodeId={node.id} ext={ext} nodes={nodes} onPatch={patchNode} /> : null
              })()}
              {!isLast && <div className="mt-4 border-t border-zinc-800/60" />}
            </div>
          )
        })}

        {paramNodes.length === 0 && (
          <div className="flex flex-col items-center gap-3 py-8 px-2">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="text-zinc-700">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>
            </svg>
            <p className="text-[11px] text-zinc-600 text-center leading-relaxed">
              No nodes pinned to Generate.<br/>
              Click the <span className="text-zinc-400">eye icon</span> on a node in the workflow editor.
            </p>
            <button onClick={() => navigate('workflows')}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-700 hover:border-zinc-500 text-zinc-400 hover:text-zinc-200 text-[10px] font-medium transition-colors">
              <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
              Open workflow editor
            </button>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="shrink-0 px-4 pt-3 pb-4 border-t border-zinc-800 flex flex-col gap-2">
        {runError && reviewedError !== runError && (
          <section role="alert" className="rounded-lg border border-red-900/70 bg-red-950/35 px-3 py-2.5">
            <p className="text-xs font-semibold text-red-200">Generation failed</p>
            <p className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-red-200/85">{runError}</p>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {isStarter && (
                <button type="button" onClick={setup.openModel} className="text-xs font-medium text-red-200 underline underline-offset-2">
                  Model settings
                </button>
              )}
              <button type="button" onClick={() => setReviewedError(runError)} className="text-xs font-medium text-red-200 underline underline-offset-2">
                Dismiss
              </button>
            </div>
          </section>
        )}
        {isStarter && !setup.installed && (setup.loadError ?? setup.installError) && (
          <p role="alert" className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-red-900/70 bg-red-950/35 px-3 py-2 text-xs text-red-200">
            {setup.loadError ?? setup.installError}
          </p>
        )}
        {setupMessage && !isRunning && (
          <p role="status" className="rounded-lg border border-amber-800/55 bg-amber-950/35 px-2.5 py-2 text-xs text-amber-200">
            {setupMessage}
          </p>
        )}
        {isRunning ? (
          <button type="button" onClick={() => void cancel()}
            className="w-full rounded-lg bg-red-600 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-red-700">
            Stop
          </button>
        ) : starterBlocker?.action ? (
          <button type="button" onClick={starterBlocker.onClick} disabled={starterBlocker.disabled}
            className="w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-dark disabled:cursor-not-allowed disabled:opacity-40">
            {starterBlocker.action}
          </button>
        ) : (
          <button type="button" onClick={handleGenerate} disabled={Boolean(setupMessage)}
            className="w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-dark disabled:cursor-not-allowed disabled:opacity-40">
            {runError ? 'Try again' : 'Generate 3D Model'}
          </button>
        )}
      </div>
    </div>
  )
}

// ─── Main panel ───────────────────────────────────────────────────────────────

export default function WorkflowPanel() {
  const { workflows, load, activeId } = useWorkflowsStore()
  const { modelExtensions, processExtensions } = useExtensionsStore()
  const loadExtensions         = useExtensionsStore((s) => s.loadExtensions)
  const { navigate, params, clearParams } = useNavStore()
  const requestedWorkflow = params?.workflow
  // null follows the default: the editor's active workflow, else the starter.
  const [picked, setSelectedId] = useState<string | null>(requestedWorkflow ?? null)
  // The default depends on saved workflows, so wait for them before mounting a
  // canvas (which could otherwise take an image handed over from Image Studio).
  const [workflowsReady, setWorkflowsReady] = useState(() => Boolean(requestedWorkflow) || activeId !== null)
  const starterWorkflow = useMemo(() => createImageTo3DWorkflow(useStarterImage.getState().image), [])
  const choices = useMemo(() => [starterWorkflow, ...workflows], [starterWorkflow, workflows])
  const workflow = choices.find((w) => w.id === (picked ?? activeId)) ?? starterWorkflow
  const selectedId = workflow.id
  // The starter is rebuilt from the latest starter image only when it is selected.
  const canvasWorkflow = useMemo(
    () => workflow.id === IMAGE_TO_3D_WORKFLOW_ID ? createImageTo3DWorkflow(useStarterImage.getState().image) : workflow,
    [workflow],
  )

  useEffect(() => {
    usePanelWorkflow.setState({ id: selectedId })
  }, [selectedId])
  useEffect(() => () => usePanelWorkflow.setState({ id: null }), [])

  const allExtensions = useMemo(
    () => buildAllWorkflowExtensions(modelExtensions, processExtensions),
    [modelExtensions, processExtensions],
  )

  // eslint-disable-next-line react-hooks/exhaustive-deps -- load once on mount
  useEffect(() => { void load().finally(() => setWorkflowsReady(true)); loadExtensions() }, [])

  useEffect(() => {
    if (!requestedWorkflow) return
    setSelectedId(requestedWorkflow)
    clearParams()
  }, [requestedWorkflow, clearParams])

  return (
    <div className="flex flex-col flex-1 min-h-0">

      {/* Header */}
      <div className="shrink-0 px-4 pt-3 pb-3 border-b border-zinc-800 flex flex-col gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-500">Workflow</h2>
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <WorkflowDropdown workflows={choices} value={selectedId} onChange={setSelectedId} />
          </div>
          {selectedId !== IMAGE_TO_3D_WORKFLOW_ID && (
            <button
              onClick={() => { useWorkflowsStore.getState().setActive(selectedId); navigate('workflows') }}
              title="Edit workflow"
              className="shrink-0 p-1.5 rounded-lg border border-zinc-700 bg-zinc-800/60 text-zinc-400
                         hover:text-zinc-100 hover:bg-zinc-700 hover:border-zinc-600 transition-colors"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
            </button>
          )}
        </div>
      </div>

      {workflowsReady && (
        <ReactFlowProvider>
          <EmbeddedCanvas key={workflow.id} workflow={canvasWorkflow} allExtensions={allExtensions} />
        </ReactFlowProvider>
      )}
    </div>
  )
}
