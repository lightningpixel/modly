// Pure logic behind the Print page's orientation tools: click-vs-drag guard
// for picking a face, normal normalization, result summaries, and undo/redo
// availability across current and library models. Kept free of React and
// three.js so node --test can load it directly.

import { redoDepth, undoDepth, type MeshHistory } from '../../shared/stores/meshHistory'

/** Maximum pointer travel (in px) that still counts as a face pick click rather than an orbit drag. */
export const FACE_CLICK_MAX_DELTA_PX = 5

export interface FaceNormalParams {
  normal_x: number
  normal_y: number
  normal_z: number
}

export function isFaceClick(pointerDeltaPx: number): boolean {
  return Number.isFinite(pointerDeltaPx) && pointerDeltaPx >= 0 && pointerDeltaPx <= FACE_CLICK_MAX_DELTA_PX
}

/** Normalize a 3D face normal into the params expected by lay_flat_on_face, or null if degenerate. */
export function normalizeFaceNormal(normal: { x: number; y: number; z: number }): FaceNormalParams | null {
  const { x, y, z } = normal
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
  const len = Math.hypot(x, y, z)
  if (len <= 1e-8) return null
  return {
    normal_x: x / len,
    normal_y: y / len,
    normal_z: z / len,
  }
}

/** Human-readable status summary after running auto_orient_print. */
export function formatAutoOrientSummary(response: Record<string, unknown>): string {
  const rotated = response.rotated === true
  const base = typeof response.base_area_percent === 'number' && Number.isFinite(response.base_area_percent)
    ? response.base_area_percent
    : null
  const overhang = typeof response.overhang_percent === 'number' && Number.isFinite(response.overhang_percent)
    ? response.overhang_percent
    : null

  if (!rotated) {
    return overhang !== null
      ? `Already in the best print orientation (${overhang.toFixed(1)}% overhang).`
      : 'Already in the best print orientation.'
  }
  if (base !== null && overhang !== null) {
    return `Auto-oriented on plate (${base.toFixed(1)}% base contact, ${overhang.toFixed(1)}% overhang).`
  }
  return 'Auto-oriented flat on the build plate.'
}

export interface PrintUndoState {
  canUndo: boolean
  canRedo: boolean
  undoCount: number
  redoCount: number
}

export function printUndoState(
  sourceKind: 'current' | 'library',
  currentHistory: MeshHistory,
  libraryHistory: MeshHistory,
): PrintUndoState {
  const active = sourceKind === 'library' ? libraryHistory : currentHistory
  const undoCount = undoDepth(active)
  const redoCount = redoDepth(active)
  return {
    canUndo: undoCount > 0,
    canRedo: redoCount > 0,
    undoCount,
    redoCount,
  }
}
