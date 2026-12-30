import { create } from 'zustand'
// Relative, so the store loads under `node --test`.
import { extensionPage, isExtensionPage, type Page } from '../pages/pageRegistry'
import { readStartPage } from '../pages/startPage'
import { useExtensionsStore } from './extensionsStore'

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

// An uninstalled page is closed, wherever the uninstall came from (Extensions
// page, agent, folder removed on disk): the user must not be left on a blank page.
useExtensionsStore.subscribe((state, previous) => {
  if (state.pageExtensions === previous.pageExtensions) return
  const available = new Set<Page>(state.pageExtensions.filter((ext) => !ext.corrupted).map((ext) => extensionPage(ext.id)))
  const { currentPage, openedExtensionPages, navigate } = useNavStore.getState()
  const opened = openedExtensionPages.filter((page) => available.has(page))
  if (opened.length !== openedExtensionPages.length) useNavStore.setState({ openedExtensionPages: opened })
  if (isExtensionPage(currentPage) && !available.has(currentPage)) navigate('models')
})
