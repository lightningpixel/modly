import type { AnyExtension, ExtensionNode, ModelExtension, WFEdge, WFNode, Workflow } from '../../shared/types/electron.d'
import imageToMeshRaw from './starters/image-to-mesh.json' with { type: 'json' }
import imageToPrintableMeshRaw from './starters/image-to-printable-mesh.json' with { type: 'json' }
import imageToLowPolyGameAssetRaw from './starters/image-to-low-poly-game-asset.json' with { type: 'json' }

export type StarterDataType = 'image' | 'text' | 'mesh' | 'audio' | 'scene'

export interface StarterModelSlot {
  /** Node id inside `nodes` whose `data.extensionId` is bound to a matching installed model. */
  nodeId: string
  input: StarterDataType
  output: StarterDataType
  /** Human-readable role shown when no matching model extension is installed. */
  label: string
}

export interface StarterWorkflowTemplate {
  id: string
  name: string
  summary: string
  description: string
  steps: readonly string[]
  modelSlots?: readonly StarterModelSlot[]
  nodes: readonly WFNode[]
  edges: readonly WFEdge[]
}

export interface RecommendedExtension {
  id: string
  name: string
  description: string
  githubUrl: string
}

export interface ModelCandidate {
  /** Workflow extension node id: "<extensionId>/<nodeId>". */
  fullId: string
  extensionId: string
  extensionName: string
  nodeId: string
  nodeName: string
  displayName: string
  node: ExtensionNode
  needsWeights: boolean
  weightsReady: boolean
}

export type MissingStarterRequirement =
  | {
      kind: 'model-slot'
      nodeId: string
      label: string
      input: StarterDataType
      output: StarterDataType
      recommended: readonly RecommendedExtension[]
    }
  | {
      kind: 'extension'
      nodeId: string
      fullNodeId: string
      extensionId: string
      label: string
    }

export interface StarterReadiness {
  ready: boolean
  slotCandidates: Record<string, ModelCandidate[]>
  selectedCandidates: Record<string, ModelCandidate>
  missing: MissingStarterRequirement[]
  needsModelWeights: boolean
}

export const RECOMMENDED_IMAGE_TO_MESH_EXTENSIONS: readonly RecommendedExtension[] = [
  {
    id: 'hunyuan3d-mini-turbo',
    name: 'Hunyuan3D 2 Mini Turbo',
    description: 'Fast image-to-3D generation — great for first runs.',
    githubUrl: 'https://github.com/lightningpixel/modly-hunyuan3d-mini-turbo-extension',
  },
  {
    id: 'hunyuan3d-mini',
    name: 'Hunyuan3D 2 Mini',
    description: 'Higher-detail image-to-3D mesh generation.',
    githubUrl: 'https://github.com/lightningpixel/modly-hunyuan3d-mini-extension',
  },
  {
    id: 'triposg',
    name: 'TripoSG',
    description: 'High-fidelity image-to-3D geometry generator.',
    githubUrl: 'https://github.com/lightningpixel/modly-triposg-extension',
  },
  {
    id: 'trellis2-gguf',
    name: 'Trellis2 GGUF',
    description: 'Quantized image-to-3D model with lower-VRAM weight variants.',
    githubUrl: 'https://github.com/lightningpixel/modly-trellis2-gguf-extension',
  },
]

export const STARTER_WORKFLOWS: readonly StarterWorkflowTemplate[] = [
  imageToMeshRaw as StarterWorkflowTemplate,
  imageToPrintableMeshRaw as StarterWorkflowTemplate,
  imageToLowPolyGameAssetRaw as StarterWorkflowTemplate,
]

const BUILTIN_EXTENSION_LABELS: Record<string, string> = {
  'mesh-repair': 'Mesh Repair',
  'mesh-optimizer': 'Mesh Optimizer',
  'mesh-smoother': 'Mesh Smoother',
  'mesh-remesher': 'Mesh Remesher',
  'mesh-exporter': 'Mesh Exporter',
}

export function nodeRequiresWeights(node: ExtensionNode): boolean {
  return Boolean(node.hfRepo || node.hasModelSources || node.weightGroups?.length)
}

/**
 * True when a model extension node can run cleanly from a single upstream node
 * of `slot.input` and produces `slot.output` (rejecting nodes that also require
 * another input type, e.g. a texture node requiring both mesh and image).
 */
export function nodeMatchesModelSlot(node: ExtensionNode, slot: StarterModelSlot): boolean {
  if (node.output !== slot.output) return false
  const slotTypes = node.inputs && node.inputs.length > 0 ? node.inputs : [node.input]
  if (!slotTypes.includes(slot.input)) return false
  const requiredTypes = slotTypes.filter((_, index) => node.inputsRequired?.[index] !== false)
  return requiredTypes.every((type) => type === slot.input)
}

function candidateDisplayName(ext: ModelExtension, node: ExtensionNode): string {
  return ext.nodes.length > 1 ? `${ext.name} — ${node.name}` : ext.name
}

export function findMatchingModelCandidates(
  extensions: readonly AnyExtension[],
  slot: StarterModelSlot,
  downloadedModelIds?: ReadonlySet<string>,
): ModelCandidate[] {
  const candidates: ModelCandidate[] = []

  for (const ext of extensions) {
    if (ext.type !== 'model' || ext.corrupted) continue
    for (const node of ext.nodes) {
      if (!nodeMatchesModelSlot(node, slot)) continue
      const fullId = `${ext.id}/${node.id}`
      const needsWeights = nodeRequiresWeights(node)
      const weightsReady = !needsWeights || Boolean(downloadedModelIds?.has(fullId))
      candidates.push({
        fullId,
        extensionId: ext.id,
        extensionName: ext.name,
        nodeId: node.id,
        nodeName: node.name,
        displayName: candidateDisplayName(ext, node),
        node,
        needsWeights,
        weightsReady,
      })
    }
  }

  // Prefer models whose weights are already ready on disk, then sort deterministically by name.
  return candidates.sort((a, b) => {
    if (a.weightsReady !== b.weightsReady) return a.weightsReady ? -1 : 1
    return a.displayName.localeCompare(b.displayName)
  })
}

function installedNodeIds(extensions: readonly AnyExtension[]): Set<string> {
  const ids = new Set<string>()
  for (const ext of extensions) {
    if (ext.corrupted) continue
    for (const node of ext.nodes) {
      ids.add(`${ext.id}/${node.id}`)
    }
  }
  return ids
}

function recommendedForSlot(slot: StarterModelSlot): readonly RecommendedExtension[] {
  if (slot.input === 'image' && slot.output === 'mesh') {
    return RECOMMENDED_IMAGE_TO_MESH_EXTENSIONS
  }
  return []
}

export function evaluateStarterReadiness(
  template: StarterWorkflowTemplate,
  extensions: readonly AnyExtension[],
  options?: {
    downloadedModelIds?: ReadonlySet<string>
    selectedBindings?: Readonly<Record<string, string>>
  },
): StarterReadiness {
  const slotByNodeId = new Map((template.modelSlots ?? []).map((slot) => [slot.nodeId, slot]))
  const slotCandidates: Record<string, ModelCandidate[]> = {}
  const selectedCandidates: Record<string, ModelCandidate> = {}
  const missing: MissingStarterRequirement[] = []

  for (const slot of template.modelSlots ?? []) {
    const candidates = findMatchingModelCandidates(extensions, slot, options?.downloadedModelIds)
    slotCandidates[slot.nodeId] = candidates
    if (candidates.length === 0) {
      missing.push({
        kind: 'model-slot',
        nodeId: slot.nodeId,
        label: slot.label,
        input: slot.input,
        output: slot.output,
        recommended: recommendedForSlot(slot),
      })
      continue
    }
    const requested = options?.selectedBindings?.[slot.nodeId]
    const chosen = (requested ? candidates.find((c) => c.fullId === requested) : undefined) ?? candidates[0]
    selectedCandidates[slot.nodeId] = chosen
  }

  const available = installedNodeIds(extensions)
  const seenMissingExt = new Set<string>()
  for (const node of template.nodes) {
    if (node.type !== 'extensionNode' || slotByNodeId.has(node.id)) continue
    const fullNodeId = node.data.extensionId ?? ''
    if (!fullNodeId || available.has(fullNodeId)) continue
    if (seenMissingExt.has(fullNodeId)) continue
    seenMissingExt.add(fullNodeId)
    const extId = fullNodeId.split('/')[0] || fullNodeId
    missing.push({
      kind: 'extension',
      nodeId: node.id,
      fullNodeId,
      extensionId: extId,
      label: BUILTIN_EXTENSION_LABELS[extId] ?? extId,
    })
  }

  const needsModelWeights = Object.values(selectedCandidates).some((candidate) => !candidate.weightsReady)

  return {
    ready: missing.length === 0,
    slotCandidates,
    selectedCandidates,
    missing,
    needsModelWeights,
  }
}

export function uniqueWorkflowName(baseName: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()))
  const trimmed = baseName.trim() || 'Starter Workflow'
  if (!taken.has(trimmed.toLowerCase())) return trimmed
  let suffix = 2
  while (taken.has(`${trimmed} (${suffix})`.toLowerCase())) {
    suffix += 1
  }
  return `${trimmed} (${suffix})`
}

export function buildDefaultNodeParams(
  node: ExtensionNode,
  installedVariants?: readonly string[],
): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  for (const field of node.paramsSchema ?? []) {
    params[field.id] = field.default
  }
  if (node.paramDefaults) {
    for (const [key, value] of Object.entries(node.paramDefaults)) {
      params[key] = value
    }
  }
  // If the model declares weight variants and the user only downloaded a non-default
  // variant, pre-select an installed variant so generation runs cleanly immediately.
  const variants = node.weightVariants
  if (variants && installedVariants && installedVariants.length > 0) {
    const current = String(params[variants.param] ?? variants.default)
    if (!installedVariants.includes(current)) {
      const preferred = variants.options.find((opt) => installedVariants.includes(opt.id))?.id ?? installedVariants[0]
      params[variants.param] = preferred
    }
  }
  return params
}

export interface InstantiateStarterOptions {
  existingWorkflows?: readonly Pick<Workflow, 'name'>[]
  downloadedModelIds?: ReadonlySet<string>
  selectedBindings?: Readonly<Record<string, string>>
  installedWeightVariants?: Readonly<Record<string, readonly string[]>>
  id?: string
  now?: string
}

export type InstantiateStarterResult =
  | { ok: true; workflow: Workflow; readiness: StarterReadiness }
  | { ok: false; readiness: StarterReadiness }

export function instantiateStarterWorkflow(
  template: StarterWorkflowTemplate,
  extensions: readonly AnyExtension[],
  options?: InstantiateStarterOptions,
): InstantiateStarterResult {
  const readiness = evaluateStarterReadiness(template, extensions, {
    downloadedModelIds: options?.downloadedModelIds,
    selectedBindings: options?.selectedBindings,
  })
  if (!readiness.ready) {
    return { ok: false, readiness }
  }

  const now = options?.now ?? new Date().toISOString()
  const id = options?.id ?? crypto.randomUUID()
  const name = uniqueWorkflowName(
    template.name,
    (options?.existingWorkflows ?? []).map((w) => w.name),
  )

  const nodes: WFNode[] = template.nodes.map((node) => {
    const bound = readiness.selectedCandidates[node.id]
    const baseParams = { ...(node.data.params ?? {}) }
    if (bound) {
      const defaults = buildDefaultNodeParams(
        bound.node,
        options?.installedWeightVariants?.[bound.fullId],
      )
      return {
        ...node,
        position: { ...node.position },
        data: {
          ...node.data,
          extensionId: bound.fullId,
          params: { ...defaults, ...baseParams },
        },
      }
    }
    return {
      ...node,
      position: { ...node.position },
      data: {
        ...node.data,
        params: baseParams,
      },
    }
  })

  const edges: WFEdge[] = template.edges.map((edge) => ({ ...edge }))

  const workflow: Workflow = {
    id,
    name,
    description: template.description,
    nodes,
    edges,
    createdAt: now,
    updatedAt: now,
  }

  return { ok: true, workflow, readiness }
}

export interface UseStarterDeps {
  saveWorkflow: (workflow: Workflow) => Promise<{ success: boolean; error?: string }>
  openWorkflow: (id: string) => void
  openInGenerate: () => void
}

export type UseStarterOutcome =
  | { status: 'opened'; workflow: Workflow; readiness: StarterReadiness }
  | { status: 'missing-extensions'; readiness: StarterReadiness }
  | { status: 'save-failed'; error: string }

/**
 * Copy a starter workflow into the user's workflows directory and open it in
 * Generate so a first generation can run without opening the workflow editor.
 * Refuses to create or open a broken graph when required extensions are missing.
 */
export async function copyAndOpenStarterWorkflow(
  template: StarterWorkflowTemplate,
  extensions: readonly AnyExtension[],
  deps: UseStarterDeps,
  options?: InstantiateStarterOptions,
): Promise<UseStarterOutcome> {
  const result = instantiateStarterWorkflow(template, extensions, options)
  if (!result.ok) {
    return { status: 'missing-extensions', readiness: result.readiness }
  }

  const saved = await deps.saveWorkflow(result.workflow)
  if (!saved.success) {
    return { status: 'save-failed', error: saved.error ?? 'Could not save the starter workflow.' }
  }

  deps.openWorkflow(result.workflow.id)
  deps.openInGenerate()
  return { status: 'opened', workflow: result.workflow, readiness: result.readiness }
}
