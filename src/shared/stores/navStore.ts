import { create } from 'zustand'
// Relative, so the store loads under `node --test`.
import { isExtensionPage, type Page } from '../pages/pageRegistry'
import { readStartPage } from '../pages/startPage'

export type { Page }

/** What a page is opened on, e.g. `{ extension: 'hunyuan' }` for the Extensions page. */
export type PageParams = Readonly<Record<string, string>>

interface NavState {
  currentPage: Page
  /** Target of the last navigate() call; the page reads it, then clears it. */
  params: PageParams | null
  /** Extension pages opened since launch: they stay mounted once left. */
  openedExtensionPages: readonly Page[]
  navigate: (page: Page, params?: PageParams) => void
  /** Opens the Extensions page on one extension. */
  openExtension: (extensionId: string) => void
  clearParams: () => void
}

export const useNavStore = create<NavState>((set, get) => ({
  currentPage: readStartPage(),
  params: null,
  openedExtensionPages: [],
  navigate: (page, params) => set((state) => ({
    currentPage: page,
    params: params ?? null,
    openedExtensionPages: isExtensionPage(page) && !state.openedExtensionPages.includes(page)
      ? [...state.openedExtensionPages, page]
      : state.openedExtensionPages,
  })),
  openExtension: (extensionId) => get().navigate('models', { extension: extensionId }),
  clearParams: () => set({ params: null }),
}))
