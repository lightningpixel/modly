// Pure logic for the one-click "Prepare for 3D" image operation and its
// settings popover. Kept free of React so it can be unit-tested with node --test.

export const PREPARE_FOR_3D_OP_ID = 'prepare_for_3d'

export const PREPARE_RESOLUTIONS = [512, 768, 1024, 2048] as const
export type PrepareResolution = (typeof PREPARE_RESOLUTIONS)[number]

export const MIN_PREPARE_MARGIN = 0
export const MAX_PREPARE_MARGIN = 40

export interface PrepareFor3DParams {
  remove_background: boolean
  auto_frame: boolean
  margin: number
  resize: boolean
  size: PrepareResolution
}

export const DEFAULT_PREPARE_FOR_3D_PARAMS: PrepareFor3DParams = {
  remove_background: true,
  auto_frame: true,
  margin: 10,
  resize: true,
  size: 1024,
}

/** True when at least one pipeline step is enabled. */
export function hasEnabledPrepareStep(params: PrepareFor3DParams): boolean {
  return params.remove_background || params.auto_frame || params.resize
}

/** True when running with these params needs the ONNX Runtime + BiRefNet-lite setup. */
export function prepareNeedsSetup(params: Pick<PrepareFor3DParams, 'remove_background'>): boolean {
  return params.remove_background
}

/** Clamp margin percentage to the backend's integer [0, 40] range. */
export function clampPrepareMargin(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PREPARE_FOR_3D_PARAMS.margin
  return Math.min(MAX_PREPARE_MARGIN, Math.max(MIN_PREPARE_MARGIN, Math.round(value)))
}

/** True when every setting matches the out-of-the-box defaults. */
export function isDefaultPrepareParams(params: PrepareFor3DParams): boolean {
  return (
    params.remove_background === DEFAULT_PREPARE_FOR_3D_PARAMS.remove_background
    && params.auto_frame === DEFAULT_PREPARE_FOR_3D_PARAMS.auto_frame
    && params.margin === DEFAULT_PREPARE_FOR_3D_PARAMS.margin
    && params.resize === DEFAULT_PREPARE_FOR_3D_PARAMS.resize
    && params.size === DEFAULT_PREPARE_FOR_3D_PARAMS.size
  )
}

/** Concise pipeline summary for the button tooltip. */
export function prepareStepsSummary(params: PrepareFor3DParams): string {
  const parts: string[] = []
  if (params.remove_background) parts.push('Remove background')
  if (params.auto_frame) parts.push(`Auto-frame (${params.margin}% margin)`)
  if (params.resize) {
    parts.push(params.auto_frame ? `${params.size} × ${params.size} px` : `Resize to ${params.size} px`)
  }
  return parts.length > 0 ? parts.join(' → ') : 'Enable at least one step'
}
