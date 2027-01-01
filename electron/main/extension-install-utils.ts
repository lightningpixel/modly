import {
  normalizeModelSources,
  normalizeWeightGroupReferences,
  normalizeWeightGroups,
  normalizeWeightVariants,
  validateModelNodeIds,
  safeModelSourceId,
  type ModelWeightNode,
  type WeightVariantNode,
} from './model-sources'
import { assertSafeExtensionEntry } from './extension-path-guard'
import { validatePageManifest } from './extension-pages'

export type ExtensionType = 'model' | 'process' | 'page'

export interface InstallManifest {
  id?: string
  type?: ExtensionType
  entry?: string
  icon?: string
  opens?: string[]
  keepAlive?: boolean
  generator_class?: string
  model_sources?: unknown
  params_schema?: unknown
  weight_groups?: unknown
  nodes?: Array<{
    id?: string
    input?: unknown
    inputs?: unknown
    input_labels?: unknown
    output?: unknown
    hf_repo?: unknown
    model_sources?: unknown
    weight_groups?: unknown
    weight_variants?: unknown
  } & ModelWeightNode & WeightVariantNode>
}

export interface ValidatedInstallManifest {
  id: string
  isModel: boolean
  isProcess: boolean
  isPage: boolean
  isPythonProcess: boolean
  entryFile: string
  hasNodes: boolean
}

export interface ExtensionReloadPayload {
  reloaded: true
  models: string[]
  errors: Record<string, string>
}

export interface NormalizedNodeInputs {
  /** One type name per input slot, or undefined for a single-input node. */
  inputs?: string[]
  /** Display label per slot: explicit `input_labels`, else the objects' labels. */
  inputLabels?: string[]
  /** Set only when at least one slot is optional; true means required. */
  inputsRequired?: boolean[]
}

/**
 * A manifest may declare `inputs` as type names (`["image", "text"]`) or as
 * slot objects (`[{ "type": "image", "label": "Front", "required": false }]`).
 * Everything downstream compares slots against type names, so objects are
 * reduced to their type here and their label/required carried separately.
 */
export function normalizeNodeInputs(node: { id?: unknown; inputs?: unknown; input_labels?: unknown }): NormalizedNodeInputs {
  const explicitLabels = Array.isArray(node.input_labels) ? node.input_labels as string[] : undefined
  if (!Array.isArray(node.inputs)) return { inputLabels: explicitLabels }

  const inputs: string[] = []
  const labels: (string | undefined)[] = []
  const required: boolean[] = []
  node.inputs.forEach((entry: unknown, i: number) => {
    if (typeof entry === 'string') {
      inputs.push(entry)
      labels.push(undefined)
      required.push(true)
      return
    }
    const slot = entry as { type?: unknown; label?: unknown; name?: unknown; required?: unknown } | null
    if (!slot || typeof slot !== 'object' || typeof slot.type !== 'string') {
      throw new Error(`manifest.json: ${String(node.id ?? 'node')} inputs[${i}] must be a type name or an object with a "type"`)
    }
    inputs.push(slot.type)
    labels.push(typeof slot.label === 'string' ? slot.label : typeof slot.name === 'string' ? slot.name : undefined)
    required.push(slot.required !== false)
  })

  const derivedLabels = labels.some((label) => label !== undefined)
    ? labels.map((label, i) => label ?? inputs[i])
    : undefined
  return {
    inputs,
    inputLabels: explicitLabels ?? derivedLabels,
    inputsRequired: required.every(Boolean) ? undefined : required,
  }
}

export function assertSupportedSceneNodeShape(
  kind: 'model' | 'process',
  node: { id?: string; input?: unknown; inputs?: unknown; output?: unknown },
  declaredInputs: unknown[],
  output: unknown,
): void {
  const usesSceneInput = declaredInputs.includes('scene')
  if (kind === 'process' && (usesSceneInput || output === 'scene')) {
    throw new Error('manifest.json: scene input and output are supported only for model nodes')
  }
  if (kind === 'model' && usesSceneInput && (node.inputs !== undefined || node.input !== 'scene')) {
    throw new Error(`manifest.json: ${node.id ?? 'node'} must declare scene as its single input field`)
  }
}

/**
 * Owner and repo of a pasted github.com URL. Accepts the clone URL form
 * ("<repo>.git"), which the GitHub API would otherwise answer with a 404.
 */
export function parseGitHubRepoUrl(input: string): { owner: string; repo: string } {
  const parsed = new URL(input.trim())
  if (parsed.hostname !== 'github.com') throw new Error('Invalid URL: must be a GitHub repository (github.com)')
  const [owner, rawRepo] = parsed.pathname.split('/').filter(Boolean)
  const repo = rawRepo?.replace(/\.git$/, '')
  if (!owner || !repo) throw new Error('Invalid URL: expected format https://github.com/owner/repo')
  return { owner, repo }
}

/** The type a manifest declares; anything unknown is a model, as it always was. */
export function extensionTypeOf(manifest: { type?: unknown }): ExtensionType {
  return manifest.type === 'process' || manifest.type === 'page' ? manifest.type : 'model'
}

export type IncompleteInstallRecoveryAction =
  | 'none'
  | 'remove-incomplete'
  | 'restore-backup'

export function validateInstallManifest(
  manifest: InstallManifest,
  opts: {
    hasEntryFile: (entryFile: string) => boolean
    hasGeneratorFile: () => boolean
  },
  sourceLabel: string,
): ValidatedInstallManifest {
  if (!manifest.id) throw new Error('manifest.json: required field "id" missing')

  if (manifest.type === 'page') {
    const entryFile = validatePageManifest(manifest)
    if (!opts.hasEntryFile(entryFile)) {
      throw new Error(`manifest.json: entry file "${entryFile}" missing from ${sourceLabel}`)
    }
    return {
      id: manifest.id,
      isModel: false,
      isProcess: false,
      isPage: true,
      isPythonProcess: false,
      entryFile,
      hasNodes: false,
    }
  }

  const isProcess = manifest.type === 'process'
  const entryFile = isProcess
    ? assertSafeExtensionEntry(manifest.entry ?? 'processor.js')
    : manifest.entry ?? 'processor.js'
  const nodes = Array.isArray(manifest.nodes) ? manifest.nodes.filter((node) => node?.id) : []
  if (manifest.model_sources !== undefined) {
    throw new Error('manifest.json: model_sources must be declared on a model node')
  }
  if (isProcess && manifest.weight_groups !== undefined) {
    throw new Error('manifest.json: weight_groups is supported only for model extensions')
  }
  const weightGroups = normalizeWeightGroups(manifest)
  if (weightGroups || nodes.some((node) => node.model_sources !== undefined || node.weight_groups !== undefined)) {
    validateModelNodeIds(manifest.nodes ?? [])
  }
  for (const node of Array.isArray(manifest.nodes) ? manifest.nodes : []) {
    const declaredInputs = normalizeNodeInputs(node).inputs ?? [node.input ?? 'image']
    const output = node.output ?? 'mesh'
    assertSupportedSceneNodeShape(isProcess ? 'process' : 'model', node, declaredInputs, output)
    const usesSharedWeights = weightGroups !== undefined || node.weight_groups !== undefined
    if (usesSharedWeights && typeof node.id === 'string' && node.id.toLowerCase() === '_shared') {
      throw new Error('manifest.json: model node id "_shared" is reserved')
    }
    if (isProcess && node.weight_variants !== undefined) {
      throw new Error('manifest.json: weight_variants is supported only for model nodes')
    }
    if (isProcess && (node.model_sources !== undefined || node.weight_groups !== undefined)) {
      throw new Error('manifest.json: model_sources and weight_groups are supported only for model nodes')
    }
    if (!usesSharedWeights && node.model_sources === undefined && node.weight_variants === undefined) continue
    const nodeId = safeModelSourceId(node.id, 'model node id')
    if (node.model_sources !== undefined) normalizeModelSources(node)
    // Before the weight_groups/hf_repo check, so a variants + groups node gets
    // the explicit "cannot be combined" error.
    normalizeWeightVariants(node, node.params_schema ?? manifest.params_schema)
    normalizeWeightGroupReferences(node, weightGroups, `nodes[${nodeId}].weight_groups`)
    if (node.weight_groups !== undefined && node.hf_repo !== undefined) {
      throw new Error(
        `manifest.json: model node "${nodeId}" must use model_sources for private weights when weight_groups are declared`,
      )
    }
  }

  if (isProcess) {
    if (!opts.hasEntryFile(entryFile)) {
      throw new Error(`manifest.json: entry file "${entryFile}" missing from ${sourceLabel}`)
    }
  } else {
    if (!opts.hasGeneratorFile()) throw new Error(`generator.py missing from ${sourceLabel}`)
    if (!manifest.generator_class) throw new Error('manifest.json: required field "generator_class" missing')
  }

  return {
    id: manifest.id,
    isModel: !isProcess,
    isProcess,
    isPage: false,
    isPythonProcess: isProcess && entryFile.endsWith('.py'),
    entryFile,
    hasNodes: nodes.length > 0,
  }
}

export function isSetupFailureFatal(kind: {
  isProcess: boolean
  isPythonProcess: boolean
}): boolean {
  return !kind.isProcess || kind.isPythonProcess
}

export function assertCompatibleExtensionUpdateType(
  currentManifest: InstallManifest,
  nextManifest: InstallManifest,
): void {
  const currentType = extensionTypeOf(currentManifest)
  const nextType = extensionTypeOf(nextManifest)
  if (currentType !== nextType) {
    throw new Error(
      `Cannot update an extension from ${currentType} to ${nextType}. `
      + 'Uninstall the existing extension first, then install the new type.',
    )
  }
}

export function validateExistingExtensionReplacement(
  currentManifestJson: string,
  nextManifest: InstallManifest,
  opts: {
    hasEntryFile: (entryFile: string) => boolean
    hasGeneratorFile: () => boolean
  },
  sourceLabel: string,
): ValidatedInstallManifest {
  let currentManifest: unknown
  try {
    currentManifest = JSON.parse(currentManifestJson)
  } catch {
    throw new Error(
      'Cannot safely replace the existing extension because its manifest.json '
      + 'is unreadable or invalid. Uninstall it first.',
    )
  }

  if (
    typeof currentManifest !== 'object'
    || currentManifest === null
    || Array.isArray(currentManifest)
  ) {
    throw new Error(
      'Cannot safely replace the existing extension because its manifest.json '
      + 'is unreadable or invalid. Uninstall it first.',
    )
  }

  let validated: ValidatedInstallManifest
  try {
    validated = validateInstallManifest(
      currentManifest as InstallManifest,
      opts,
      sourceLabel,
    )
  } catch (error) {
    throw new Error(
      'Cannot safely replace the existing extension because its manifest.json '
      + `or referenced runtime files are invalid. Uninstall it first. ${String(error)}`,
    )
  }

  if (validated.id !== nextManifest.id) {
    throw new Error(
      `Cannot safely replace extension "${nextManifest.id ?? ''}" because the existing `
      + `manifest identifies "${validated.id}". Uninstall it first.`,
    )
  }
  assertCompatibleExtensionUpdateType(currentManifest as InstallManifest, nextManifest)
  return validated
}

export function markExtensionInstallationInterrupted<T extends object>(
  extension: T,
  interrupted: boolean,
): T | (T & { corrupted: true; manifestError: 'incomplete' }) {
  if (!interrupted) return extension
  return {
    ...extension,
    corrupted: true,
    manifestError: 'incomplete',
  }
}

export function expectedModelIds(manifest: InstallManifest): string[] {
  if (extensionTypeOf(manifest) !== 'model') return []
  if (typeof manifest.id !== 'string' || !manifest.id) {
    throw new Error('manifest.json: required field "id" missing')
  }

  const nodeIds = Array.isArray(manifest.nodes)
    ? manifest.nodes
      .map((node) => node?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []

  return nodeIds.length > 0
    ? [...new Set(nodeIds.map((nodeId) => `${manifest.id}/${nodeId}`))]
    : [manifest.id]
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.values(value).every((entry) => typeof entry === 'string')
}

function parseExtensionReloadPayload(payload: unknown): ExtensionReloadPayload {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Extension reload returned a malformed response')
  }

  const candidate = payload as Record<string, unknown>
  if (candidate.reloaded !== true
      || !Array.isArray(candidate.models)
      || !candidate.models.every((modelId) => typeof modelId === 'string')
      || !isStringRecord(candidate.errors)) {
    throw new Error('Extension reload returned a malformed response')
  }

  return {
    reloaded: true,
    models: candidate.models as string[],
    errors: candidate.errors,
  }
}

export function validateExtensionReloadPayload(
  payload: unknown,
  extensionId: string,
  expectedIds: string[],
): ExtensionReloadPayload {
  const parsed = parseExtensionReloadPayload(payload)
  const matchingErrors = Object.entries(parsed.errors).filter(([key]) =>
    key === extensionId || key.startsWith(`${extensionId}/`),
  )
  if (matchingErrors.length > 0) {
    const detail = matchingErrors.map(([key, message]) => `${key}: ${message}`).join('; ')
    throw new Error(`Runtime registration failed for extension "${extensionId}": ${detail}`)
  }

  const registered = new Set(parsed.models)
  const missing = expectedIds.filter((modelId) => !registered.has(modelId))
  if (missing.length > 0) {
    throw new Error(
      `Runtime registration failed for extension "${extensionId}": `
      + `missing model ${missing.length === 1 ? 'ID' : 'IDs'} ${missing.join(', ')}`,
    )
  }

  return parsed
}

export function validateExtensionQuarantinePayload(
  payload: unknown,
  extensionId: string,
  forbiddenIds: string[],
): ExtensionReloadPayload {
  const parsed = parseExtensionReloadPayload(payload)
  const registered = new Set(parsed.models)
  const stillRegistered = forbiddenIds.filter((modelId) => registered.has(modelId))
  if (stillRegistered.length > 0) {
    throw new Error(
      `Runtime quarantine failed for extension "${extensionId}": `
      + `model ${stillRegistered.length === 1 ? 'ID is' : 'IDs are'} still registered `
      + stillRegistered.join(', '),
    )
  }
  return parsed
}

export function incompleteInstallRecoveryAction(state: {
  destinationExists: boolean
  destinationIncomplete: boolean
  backupExists: boolean
}): IncompleteInstallRecoveryAction {
  if (!state.destinationExists || state.destinationIncomplete) {
    return state.backupExists ? 'restore-backup' : state.destinationIncomplete ? 'remove-incomplete' : 'none'
  }
  return 'none'
}
