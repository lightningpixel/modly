import assert from 'node:assert/strict'
import test from 'node:test'
import { reachesSceneOutput } from '../workflows/nodeBehaviors'
import { validateWorkflowPreflight } from '../workflows/preflight'
import type { WorkflowExtension } from '../workflows/mockExtensions'
import {
  createImageTo3DWorkflow, IMAGE_TO_3D_IMAGE_NODE, IMAGE_TO_3D_MODEL_ID,
  IMAGE_TO_3D_WORKFLOW_ID,
} from './imageTo3DWorkflow'

const model: WorkflowExtension = {
  id: IMAGE_TO_3D_MODEL_ID,
  extensionId: 'hunyuan3d-mini-turbo',
  extensionName: 'Hunyuan3D 2 Mini Turbo',
  extensionAuthor: 'Lightning Pixel',
  nodeId: 'generate',
  name: 'Generate Mesh',
  description: '',
  input: 'image',
  output: 'mesh',
  params: [],
  builtin: false,
  type: 'model',
}

test('the built-in workflow wires the selected image through the official model to the scene', () => {
  const image = { filePath: '/images/input.png', preview: 'data:image/png;base64,AA==' }
  const workflow = createImageTo3DWorkflow(image)
  const imageNode = workflow.nodes.find((node) => node.id === IMAGE_TO_3D_IMAGE_NODE)
  const modelNode = workflow.nodes.find((node) => node.data.extensionId === IMAGE_TO_3D_MODEL_ID)

  assert.ok(imageNode?.data.showInGenerate)
  assert.deepEqual(imageNode.data.params, image)
  assert.ok(modelNode)
  assert.deepEqual(modelNode.data.params, {}, 'use runtime manifest defaults')
  assert.equal(workflow.edges.find((edge) => edge.target === modelNode.id)?.targetHandle, 'input-0')
  assert.equal(workflow.edges.find((edge) => edge.source === modelNode.id)?.sourceHandle, 'output')
  assert.equal(reachesSceneOutput(modelNode.id, workflow.edges, new Map(workflow.nodes.map((node) => [node.id, node]))), true)
  assert.deepEqual(validateWorkflowPreflight(workflow, [model]), [])
})

test('the built-in workflow cannot collide with a saved workflow or retain a previous image', () => {
  assert.match(IMAGE_TO_3D_WORKFLOW_ID, /:/, 'saved workflow IDs cannot contain a colon')
  const workflow = createImageTo3DWorkflow(null)
  assert.deepEqual(workflow.nodes.find((node) => node.id === IMAGE_TO_3D_IMAGE_NODE)?.data.params, {})
  assert.equal(validateWorkflowPreflight(workflow, [])[0]?.key, 'starter-model:missing-extension')
})
