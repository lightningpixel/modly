import { create } from 'zustand'

/** The workflow the Generate panel shows, so the HUD can leave that workflow's errors to the panel. */
export const usePanelWorkflow = create<{ id: string | null }>(() => ({ id: null }))
