import { useCallback, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import axios from 'axios'
import { useAppStore } from '@shared/stores/appStore'
import { useExtensionsStore } from '@shared/stores/extensionsStore'
import { useNavStore } from '@shared/stores/navStore'
import { mimeFromPath } from '@areas/workflows/nodes/imageUtils'
import {
  IMAGE_TO_3D_EXTENSION_ID, IMAGE_TO_3D_MODEL_ID, IMAGE_TO_3D_NODE_ID,
  IMAGE_TO_3D_SOURCE, IMAGE_TO_3D_WORKFLOW_ID, type StarterImage,
} from './imageTo3DWorkflow'

export const useStarterImage = create<{ image: StarterImage | null }>(() => ({ image: null }))

// Installation can outlive either page. Keep its state specific to this model.
const useStarterInstall = create<{ installing: boolean; installError: string | null }>(
  () => ({ installing: false, installError: null }),
)

/** Read a local image for both the runner and the Generate preview. */
export async function readImageParams(path: string): Promise<StarterImage> {
  const base64 = await window.electron.fs.readFileBase64(path)
  if (!base64) throw new Error('The image is empty or unreadable.')
  return { filePath: path, preview: `data:${mimeFromPath(path)};base64,${base64}` }
}

export function openImageTo3D(): void {
  useNavStore.getState().navigate('generate', { workflow: IMAGE_TO_3D_WORKFLOW_ID })
}

export function useImageTo3DSetup(origin: 'home' | 'generate', enabled = true) {
  const extension = useExtensionsStore((s) => s.modelExtensions.find((ext) => ext.id === IMAGE_TO_3D_EXTENSION_ID))
  const apiUrl = useAppStore((s) => s.apiUrl)
  const loading = useExtensionsStore((s) => s.loading)
  const progress = useExtensionsStore((s) => s.installProgress)
  const loadExtensions = useExtensionsStore((s) => s.loadExtensions)
  const installFromGitHub = useExtensionsStore((s) => s.installFromGitHub)
  const { installing, installError } = useStarterInstall()
  const [modelCheck, setModelCheck] = useState<{
    extension: typeof extension; apiUrl: string; weightsReady: boolean; loadError: string | undefined
  } | null>(null)
  const [weightError, setWeightError] = useState(false)
  const weightRequest = useRef(0)
  const invalidateWeightCheck = useCallback(() => { weightRequest.current++ }, [])

  const hasModelNode = !!extension && !extension.corrupted &&
    extension.nodes.some((node) => node.id === IMAGE_TO_3D_NODE_ID && node.input === 'image' && node.output === 'mesh')
  const currentCheck = modelCheck?.extension === extension && modelCheck?.apiUrl === apiUrl ? modelCheck : null
  const loadError = currentCheck?.loadError
  const installed = hasModelNode && !loadError
  const weightsReady = installed && currentCheck?.weightsReady === true
  const busy = progress !== null && progress.step !== 'done' && progress.step !== 'error'

  useEffect(() => {
    if (enabled && origin === 'home') void loadExtensions()
  }, [enabled, origin, loadExtensions])

  const refreshWeights = useCallback(async () => {
    const request = ++weightRequest.current
    setWeightError(false)
    try {
      const [weightsReady, response] = await Promise.all([
        window.electron.model.isDownloaded(IMAGE_TO_3D_MODEL_ID),
        axios.get<Record<string, string>>(`${apiUrl}/extensions/errors`, { timeout: 5000 }),
      ])
      if (request !== weightRequest.current) return
      const loadError = response.data[IMAGE_TO_3D_MODEL_ID] ?? response.data[IMAGE_TO_3D_EXTENSION_ID]
      setModelCheck({ extension, apiUrl, weightsReady, loadError })
    } catch {
      if (request !== weightRequest.current) return
      setModelCheck(null)
      setWeightError(true)
    }
  }, [apiUrl, extension])

  useEffect(() => {
    if (!enabled || !hasModelNode) return
    void refreshWeights()
    window.electron.model.onWeightsChanged(refreshWeights)
    return () => {
      invalidateWeightCheck()
      window.electron.model.offWeightsChanged()
    }
  }, [enabled, hasModelNode, refreshWeights, invalidateWeightCheck])

  async function install() {
    if (busy || useStarterInstall.getState().installing) return
    useStarterInstall.setState({ installing: true, installError: null })
    try {
      const result = await installFromGitHub(IMAGE_TO_3D_SOURCE)
      if (!result.success) {
        useStarterInstall.setState({ installError: result.error ?? 'Modly could not install the model.' })
      }
    } finally {
      useStarterInstall.setState({ installing: false })
    }
  }

  function openModel() {
    useNavStore.getState().navigate('models', {
      extension: IMAGE_TO_3D_EXTENSION_ID,
      starterReturn: origin,
    })
  }

  return {
    installed: installed && !!currentCheck, weightsReady,
    needsRepair: !!extension && !installed,
    repairUnavailable: !!extension?.corrupted && extension.manifestError !== 'incomplete',
    checking: loading || (hasModelNode && !currentCheck && !weightError),
    installing, busy, progress, installError, loadError, weightError, install, openModel, refreshWeights,
  }
}
