import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import type { AnyExtension, ModelExtension, ProcessExtension, Workflow } from '../../shared/types/electron.d'
import { buildAllWorkflowExtensions } from '../workflows/mockExtensions'
import { validateWorkflowPreflight } from '../workflows/preflight'
import {
  RECOMMENDED_IMAGE_TO_MESH_EXTENSIONS,
  STARTER_WORKFLOWS,
  copyAndOpenStarterWorkflow,
  evaluateStarterReadiness,
  findMatchingModelCandidates,
  instantiateStarterWorkflow,
  nodeMatchesModelSlot,
  uniqueWorkflowName,
} from './starterWorkflows'

function loadBuiltinProcessExtension(folder: string): ProcessExtension {
  const manifestPath = resolve('src/areas/workflows/nodes', folder, 'manifest.json')
  const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
    id: string
    name: string
    entry: string
    description?: string
    author?: string
    nodes: {
      id: string
      name: string
      input: 'image' | 'text' | 'mesh' | 'audio' | 'scene'
      output: 'image' | 'text' | 'mesh' | 'audio' | 'scene'
      params_schema?: ProcessExtension['nodes'][number]['paramsSchema']
    }[]
  }
  return {
    type: 'process',
    id: raw.id,
    name: raw.name,
    entry: raw.entry,
    description: raw.description,
    author: raw.author,
    trusted: true,
    builtin: true,
    nodes: raw.nodes.map((node) => ({
      id: node.id,
      name: node.name,
      input: node.input,
      output: node.output,
      paramsSchema: node.params_schema ?? [],
    })),
  }
}

const BUILTIN_PROCESS_EXTENSIONS: ProcessExtension[] = [
  loadBuiltinProcessExtension('mesh-repair'),
  loadBuiltinProcessExtension('mesh-optimizer'),
  loadBuiltinProcessExtension('mesh-exporter'),
]

function makeModelExtension(overrides: Partial<ModelExtension> = {}): ModelExtension {
  return {
    type: 'model',
    id: 'hunyuan3d-mini-turbo',
    name: 'Hunyuan3D 2 Mini Turbo',
    trusted: false,
    builtin: false,
    nodes: [
      {
        id: 'generate',
        name: 'Generate Mesh',
        input: 'image',
        output: 'mesh',
        hfRepo: 'tencent/Hunyuan3D-2mini',
        downloadCheck: 'model.safetensors',
        paramsSchema: [
          { id: 'steps', label: 'Steps', type: 'int', default: 5, min: 1, max: 50 },
        ],
      },
    ],
    ...overrides,
  }
}

test('ships the three bundled starter workflow templates as JSON', () => {
  assert.deepEqual(
    STARTER_WORKFLOWS.map((s) => s.id),
    ['image-to-mesh', 'image-to-printable-mesh', 'image-to-low-poly-game-asset'],
  )
  for (const starter of STARTER_WORKFLOWS) {
    assert.ok(starter.name.length > 0)
    assert.ok(starter.summary.length > 0)
    assert.ok(starter.steps.length >= 3)
    const imageNode = starter.nodes.find((node) => node.type === 'imageNode')
    assert.ok(imageNode, `${starter.id} should include an imageNode`)
    assert.equal(imageNode.data.showInGenerate, true, `${starter.id} imageNode must be pinned to Generate`)
    assert.ok(
      starter.nodes.some((node) => node.type === 'outputNode'),
      `${starter.id} should include an Add to Scene outputNode`,
    )
  }
})

test('every bundled starter passes workflow preflight with one image-to-mesh model extension', () => {
  const modelExt = makeModelExtension()
  const installed: AnyExtension[] = [...BUILTIN_PROCESS_EXTENSIONS, modelExt]
  const workflowExtensions = buildAllWorkflowExtensions([modelExt], BUILTIN_PROCESS_EXTENSIONS)

  for (const starter of STARTER_WORKFLOWS) {
    const result = instantiateStarterWorkflow(starter, installed, {
      downloadedModelIds: new Set(['hunyuan3d-mini-turbo/generate']),
      id: `wf-${starter.id}`,
      now: '2026-12-10T00:00:00.000Z',
    })
    assert.equal(result.ok, true, `${starter.id} should instantiate cleanly`)
    if (!result.ok) continue

    const issues = validateWorkflowPreflight(result.workflow, workflowExtensions)
    assert.deepEqual(issues, [], `${starter.id} should have zero preflight issues`)

    const modelNode = result.workflow.nodes.find((n) => n.id === 'model-1')
    assert.equal(modelNode?.data.extensionId, 'hunyuan3d-mini-turbo/generate')
    assert.equal(modelNode?.data.params.steps, 5)
    assert.equal(modelNode?.data.showInGenerate, true)
  }
})

test('detects missing model extension and offers official extensions instead of building a broken graph', async () => {
  const starter = STARTER_WORKFLOWS[0]
  const readiness = evaluateStarterReadiness(starter, BUILTIN_PROCESS_EXTENSIONS)

  assert.equal(readiness.ready, false)
  assert.equal(readiness.missing.length, 1)
  assert.equal(readiness.missing[0].kind, 'model-slot')
  if (readiness.missing[0].kind === 'model-slot') {
    assert.deepEqual(readiness.missing[0].recommended, RECOMMENDED_IMAGE_TO_MESH_EXTENSIONS)
  }

  let savedCalled = false
  let openedCalled = false
  let navigatedCalled = false
  const outcome = await copyAndOpenStarterWorkflow(starter, BUILTIN_PROCESS_EXTENSIONS, {
    saveWorkflow: async () => { savedCalled = true; return { success: true } },
    openWorkflow: () => { openedCalled = true },
    openInGenerate: () => { navigatedCalled = true },
  })

  assert.equal(outcome.status, 'missing-extensions')
  assert.equal(savedCalled, false)
  assert.equal(openedCalled, false)
  assert.equal(navigatedCalled, false)
})

test('detects missing built-in or named process extensions per starter', () => {
  const modelExt = makeModelExtension()
  // Only the model extension is present; mesh-repair / mesh-optimizer / mesh-exporter are missing.
  const onlyModel: AnyExtension[] = [modelExt]

  const basic = evaluateStarterReadiness(STARTER_WORKFLOWS[0], onlyModel)
  assert.equal(basic.ready, true)

  const printable = evaluateStarterReadiness(STARTER_WORKFLOWS[1], onlyModel)
  assert.equal(printable.ready, false)
  assert.deepEqual(
    printable.missing.map((m) => (m.kind === 'extension' ? m.fullNodeId : m.kind)),
    ['mesh-repair/repair', 'mesh-exporter/export'],
  )

  const lowPoly = evaluateStarterReadiness(STARTER_WORKFLOWS[2], onlyModel)
  assert.equal(lowPoly.ready, false)
  assert.deepEqual(
    lowPoly.missing.map((m) => (m.kind === 'extension' ? m.fullNodeId : m.kind)),
    ['mesh-repair/repair', 'mesh-optimizer/optimize'],
  )
})

test('model slot matching rejects corrupted extensions and multi-type required inputs', () => {
  const slot = { nodeId: 'model-1', input: 'image' as const, output: 'mesh' as const, label: 'Image-to-3D model' }

  // Texture node requires both mesh and image -> cannot run from ImageNode alone
  assert.equal(nodeMatchesModelSlot({
    id: 'texture',
    name: 'Texture',
    input: 'mesh',
    inputs: ['mesh', 'image'],
    inputsRequired: [true, true],
    output: 'mesh',
    paramsSchema: [],
  }, slot), false)

  // Multi-view model where extra image slots are optional -> compatible with single ImageNode
  assert.equal(nodeMatchesModelSlot({
    id: 'multiview',
    name: 'Multiview Generate',
    input: 'image',
    inputs: ['image', 'image'],
    inputsRequired: [true, false],
    output: 'mesh',
    paramsSchema: [],
  }, slot), true)

  const corrupted = makeModelExtension({ id: 'broken', corrupted: true })
  const candidates = findMatchingModelCandidates([corrupted], slot)
  assert.deepEqual(candidates, [])
})

test('prefers model candidates with downloaded weights and respects explicit selection', () => {
  const extA = makeModelExtension({ id: 'alpha', name: 'Alpha 3D' })
  const extB = makeModelExtension({ id: 'zeta', name: 'Zeta 3D' })
  const installed: AnyExtension[] = [...BUILTIN_PROCESS_EXTENSIONS, extA, extB]

  const readiness = evaluateStarterReadiness(STARTER_WORKFLOWS[0], installed, {
    downloadedModelIds: new Set(['zeta/generate']),
  })
  assert.equal(readiness.ready, true)
  assert.equal(readiness.needsModelWeights, false)
  assert.equal(readiness.selectedCandidates['model-1']?.fullId, 'zeta/generate')

  const overridden = evaluateStarterReadiness(STARTER_WORKFLOWS[0], installed, {
    downloadedModelIds: new Set(['zeta/generate']),
    selectedBindings: { 'model-1': 'alpha/generate' },
  })
  assert.equal(overridden.selectedCandidates['model-1']?.fullId, 'alpha/generate')
  assert.equal(overridden.needsModelWeights, true)
})

test('pre-selects an installed weight variant when the default variant is not downloaded', () => {
  const ggufExt = makeModelExtension({
    id: 'trellis2-gguf',
    name: 'Trellis2 GGUF',
    nodes: [
      {
        id: 'generate',
        name: 'Generate',
        input: 'image',
        output: 'mesh',
        hfRepo: 'org/trellis2-gguf',
        downloadCheck: 'pipeline.json',
        paramsSchema: [
          {
            id: 'quant',
            label: 'Quantization',
            type: 'select',
            default: 'Q5_K_M',
            options: [
              { value: 'Q4_K_M', label: 'Q4_K_M' },
              { value: 'Q5_K_M', label: 'Q5_K_M' },
            ],
          },
        ],
        weightVariants: {
          param: 'quant',
          default: 'Q5_K_M',
          options: [
            { id: 'Q4_K_M', label: 'Q4_K_M' },
            { id: 'Q5_K_M', label: 'Q5_K_M' },
          ],
        },
      },
    ],
  })

  const result = instantiateStarterWorkflow(
    STARTER_WORKFLOWS[0],
    [...BUILTIN_PROCESS_EXTENSIONS, ggufExt],
    {
      downloadedModelIds: new Set(['trellis2-gguf/generate']),
      installedWeightVariants: { 'trellis2-gguf/generate': ['Q4_K_M'] },
      id: 'wf-gguf',
      now: '2026-12-10T00:00:00.000Z',
    },
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  const modelNode = result.workflow.nodes.find((n) => n.id === 'model-1')
  assert.equal(modelNode?.data.params.quant, 'Q4_K_M')
})

test('copyAndOpenStarterWorkflow saves a non-colliding copy, activates it, and opens Generate directly', async () => {
  const modelExt = makeModelExtension()
  const installed: AnyExtension[] = [...BUILTIN_PROCESS_EXTENSIONS, modelExt]
  const saved: Workflow[] = []
  const openedIds: string[] = []
  let generateOpened = 0

  const outcome = await copyAndOpenStarterWorkflow(
    STARTER_WORKFLOWS[0],
    installed,
    {
      saveWorkflow: async (wf) => { saved.push(wf); return { success: true } },
      openWorkflow: (id) => { openedIds.push(id) },
      openInGenerate: () => { generateOpened += 1 },
    },
    {
      existingWorkflows: [{ name: 'Image to Mesh' }],
      downloadedModelIds: new Set(['hunyuan3d-mini-turbo/generate']),
      id: 'starter-copy-1',
      now: '2026-12-10T01:02:03.000Z',
    },
  )

  assert.equal(outcome.status, 'opened')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].id, 'starter-copy-1')
  assert.equal(saved[0].name, 'Image to Mesh (2)')
  assert.deepEqual(openedIds, ['starter-copy-1'])
  assert.equal(generateOpened, 1)

  // Original bundled template stays unmutated.
  const templateModelNode = STARTER_WORKFLOWS[0].nodes.find((n) => n.id === 'model-1')
  assert.equal(templateModelNode?.data.extensionId, '')
})

test('copyAndOpenStarterWorkflow does not open Generate when saving fails', async () => {
  const installed: AnyExtension[] = [...BUILTIN_PROCESS_EXTENSIONS, makeModelExtension()]
  let opened = false
  let navigated = false

  const outcome = await copyAndOpenStarterWorkflow(
    STARTER_WORKFLOWS[0],
    installed,
    {
      saveWorkflow: async () => ({ success: false, error: 'disk full' }),
      openWorkflow: () => { opened = true },
      openInGenerate: () => { navigated = true },
    },
  )

  assert.deepEqual(outcome, { status: 'save-failed', error: 'disk full' })
  assert.equal(opened, false)
  assert.equal(navigated, false)
})

test('uniqueWorkflowName avoids case-insensitive collisions with existing workflow names', () => {
  assert.equal(uniqueWorkflowName('Image to Mesh', []), 'Image to Mesh')
  assert.equal(uniqueWorkflowName('Image to Mesh', ['image to mesh']), 'Image to Mesh (2)')
  assert.equal(
    uniqueWorkflowName('Image to Mesh', ['Image to Mesh', 'Image to Mesh (2)']),
    'Image to Mesh (3)',
  )
})
