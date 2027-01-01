import { create } from 'zustand'
// Relative, so the store loads under `node --test`.
import { extensionPage, isExtensionPage, type Page } from '../pages/pageRegistry'
import { readStartPage } from '../pages/startPage'
import { useExtensionsStore } from './extensionsStore'

export type { Page }

/** What a page is opened on, e.g. `{ extension: 'hunyuan' }` for the Extensions page. */
export type PageParams = Readonly<Record<string, string>>

/** A file the user opens in an extension page. */
export interface PageFile {
  name: string
  /** Library path; null for a file outside the Library (an import, a generation). */
  path: string | null
  bytes: Uint8Array
}

interface NavState {
  currentPage: Page
  /** Target of the last navigate() call; the page reads it, then clears it. */
  params: PageParams | null
  /** Extension pages opened since launch: they stay mounted once left, unless they opt out. */
  openedExtensionPages: readonly Page[]
  /** By extension id: files waiting for their page to load and listen. */
  pageFiles: Readonly<Record<string, PageFile>>
  navigate: (page: Page, params?: PageParams) => void
  /** Shows an extension page and hands it a file; a newer file replaces one still waiting. */
  openInPage: (extensionId: string, file: PageFile) => void
  /** Removes and returns the file waiting for a page. */
  takePageFile: (extensionId: string) => PageFile | null
  /** Unloads an extension page; the user lands on its card if it was on screen. */
  closeExtensionPage: (extensionId: string) => void
  /** Opens the Extensions page on one extension. */
  openExtension: (extensionId: string) => void
  clearParams: () => void
}

/** Whether a page asked, in its manifest, to be unloaded once left. */
function unloadsWhenLeft(page: Page): boolean {
  return useExtensionsStore.getState().pageExtensions.some((ext) => extensionPage(ext.id) === page && ext.keepAlive === false)
}

export const useNavStore = create<NavState>((set, get) => ({
  currentPage: readStartPage(),
  params: null,
  openedExtensionPages: [],
  pageFiles: {},
  navigate: (page, params) => set((state) => {
    const kept = state.openedExtensionPages.filter((opened) => opened === page || !unloadsWhenLeft(opened))
    return {
      currentPage: page,
      params: params ?? null,
      openedExtensionPages: isExtensionPage(page) && !kept.includes(page) ? [...kept, page] : kept,
    }
  }),
  openInPage: (extensionId, file) => {
    set((state) => ({ pageFiles: { ...state.pageFiles, [extensionId]: file } }))
    get().navigate(extensionPage(extensionId))
  },
  takePageFile: (extensionId) => {
    const { [extensionId]: file, ...pageFiles } = get().pageFiles
    if (!file) return null
    set({ pageFiles })
    return file
  },
  closeExtensionPage: (extensionId) => {
    const page = extensionPage(extensionId)
    if (get().currentPage === page) get().openExtension(extensionId)
    set((state) => ({ openedExtensionPages: state.openedExtensionPages.filter((opened) => opened !== page) }))
  },
  openExtension: (extensionId) => get().navigate('models', { extension: extensionId }),
  clearParams: () => set({ params: null }),
}))

// An uninstalled page is closed, wherever the uninstall came from (Extensions
// page, agent, folder removed on disk): the user must not be left on a blank page.
useExtensionsStore.subscribe((state, previous) => {
  if (state.pageExtensions === previous.pageExtensions) return
  const available = new Set<Page>(state.pageExtensions.filter((ext) => !ext.corrupted).map((ext) => extensionPage(ext.id)))
  const { currentPage, openedExtensionPages, pageFiles, navigate } = useNavStore.getState()
  const waiting = Object.entries(pageFiles)
  const kept = waiting.filter(([id]) => available.has(extensionPage(id)))
  if (kept.length !== waiting.length) useNavStore.setState({ pageFiles: Object.fromEntries(kept) })
  const opened = openedExtensionPages.filter((page) => available.has(page))
  if (opened.length !== openedExtensionPages.length) useNavStore.setState({ openedExtensionPages: opened })
  if (isExtensionPage(currentPage) && !available.has(currentPage)) navigate('models')
})
