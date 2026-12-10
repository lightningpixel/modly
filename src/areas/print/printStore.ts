import { create } from 'zustand'
import {
  createMeshHistory,
  currentMeshUrl,
  recordMeshEdit,
  stepBack,
  stepForward,
  type MeshHistory,
} from '@shared/stores/meshHistory'

/** What the Print page shows: Generate's current mesh, or a Library asset. */
export type PrintSource =
  | { kind: 'current' }
  | { kind: 'library', id: string, name: string, url: string }

interface PrintState {
  source: PrintSource
  /** Undo/redo stack for edits made while a Library asset is selected on Print. */
  libraryHistory: MeshHistory
  setSource: (source: PrintSource) => void
  /** Replace the active Library model with an edited version (undoable). */
  applyLibraryEdit: (url: string) => void
  undoLibrary: () => void
  redoLibrary: () => void
}

// Kept across page switches, like Image Studio's history.
export const usePrintStore = create<PrintState>((set, get) => ({
  source: { kind: 'current' },
  libraryHistory: createMeshHistory(),
  setSource: (source) => set({
    source,
    libraryHistory: source.kind === 'library' && source.url ? createMeshHistory(source.url) : createMeshHistory(),
  }),
  applyLibraryEdit: (url) => {
    const { source, libraryHistory } = get()
    if (source.kind !== 'library') return
    set({
      libraryHistory: recordMeshEdit(libraryHistory, source.url || undefined, url),
      source: { ...source, url },
    })
  },
  undoLibrary: () => {
    const { source, libraryHistory } = get()
    if (source.kind !== 'library') return
    const next = stepBack(libraryHistory)
    const url = currentMeshUrl(next)
    if (next === libraryHistory || !url) return
    set({ libraryHistory: next, source: { ...source, url } })
  },
  redoLibrary: () => {
    const { source, libraryHistory } = get()
    if (source.kind !== 'library') return
    const next = stepForward(libraryHistory)
    const url = currentMeshUrl(next)
    if (next === libraryHistory || !url) return
    set({ libraryHistory: next, source: { ...source, url } })
  },
}))
