import type { Workflow } from '@shared/types/electron.d'

// A colon is invalid in a saved workflow ID, so an imported workflow cannot
// replace the built-in workflow.
export const IMAGE_TO_3D_WORKFLOW_ID = 'builtin:image-to-3d'
export const IMAGE_TO_3D_EXTENSION_ID = 'hunyuan3d-mini-turbo'
export const IMAGE_TO_3D_NODE_ID = 'generate'
export const IMAGE_TO_3D_MODEL_ID = `${IMAGE_TO_3D_EXTENSION_ID}/${IMAGE_TO_3D_NODE_ID}`
export const IMAGE_TO_3D_MODEL_NAME = 'Hunyuan3D 2 Mini Turbo'
export const IMAGE_TO_3D_SOURCE = 'https://github.com/lightningpixel/modly-hunyuan3d-mini-turbo-extension'
export const IMAGE_TO_3D_IMAGE_NODE = 'starter-image'

export interface StarterImage {
  filePath: string
  preview: string
}

export function createImageTo3DWorkflow(image: StarterImage | null): Workflow {
  const timestamp = new Date(0).toISOString()
  return {
    id: IMAGE_TO_3D_WORKFLOW_ID,
    name: 'Image to 3D',
    description: 'Generate a 3D model from one image.',
    nodes: [
      {
        id: IMAGE_TO_3D_IMAGE_NODE, type: 'imageNode', position: { x: 0, y: 0 },
        data: { enabled: true, showInGenerate: true, params: image ? { ...image } : {} },
      },
      {
        id: 'starter-model', type: 'extensionNode', position: { x: 260, y: 0 },
        // The workflow runner fills in defaults from the installed manifest.
        data: { enabled: true, extensionId: IMAGE_TO_3D_MODEL_ID, params: {} },
      },
      {
        id: 'starter-scene', type: 'outputNode', position: { x: 520, y: 0 },
        data: { enabled: true, params: {} },
      },
    ],
    edges: [
      { id: 'starter-image-model', source: IMAGE_TO_3D_IMAGE_NODE, target: 'starter-model', targetHandle: 'input-0' },
      { id: 'starter-model-scene', source: 'starter-model', sourceHandle: 'output', target: 'starter-scene' },
    ],
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}
