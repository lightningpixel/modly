import type { AssetCapability, AssetLibrarySourceScope } from '../../shared/types/assetLibrary'
import { pagesOpening } from '../../shared/pages/pageRegistry'
import { filterAssetLibraryEntries, type ProjectedAssetLibraryEntry } from '../generate/assetLibraryProjection'
import {
  ASSET_LIBRARY_CAPABILITY_SECTIONS,
  ASSET_LIBRARY_SOURCE_SCOPE_SECTIONS,
  filterAssetLibraryScopeGroups,
  filterVisibleAssetLibraryEntries,
  isAssetLibraryEntryOpenable,
  sortAssetLibraryEntries,
  type AssetLibrarySortMode,
} from '../generate/assetLibraryUi'

// What the Library page shows: the Generate picker's visibility, search and
// sort rules, plus capability and source-scope filters, as one flat list for
// the grid.

export type LibraryCapabilityFilter = AssetCapability | 'all'
export type LibraryScopeFilter = AssetLibrarySourceScope | 'all'
export type LibraryViewMode = 'grid' | 'list'

/** A page extension, as far as the Library is concerned. */
export interface OpeningPage {
  id: string
  name: string
  opens?: string[]
  corrupted?: boolean
}

export interface LibraryEntry extends ProjectedAssetLibraryEntry {
  /** The page a file opens in by default, when Generate cannot open it. */
  opensIn?: { id: string, name: string }
}

/** Marks the files that only an extension page opens. */
export function withOpeningPages(entries: ProjectedAssetLibraryEntry[], pages: readonly OpeningPage[]): LibraryEntry[] {
  return entries.map((entry) => {
    const inGenerate: boolean = isAssetLibraryEntryOpenable(entry)
    if (inGenerate || entry.state === 'unsafe') return entry
    const [page] = pagesOpening(pages, entry.workspacePath)
    return page ? { ...entry, opensIn: { id: page.id, name: page.name } } : entry
  })
}

/** Files the Library has no type for: hidden, unless an installed page opens them. */
function untypedEntries(entries: LibraryEntry[]): LibraryEntry[] {
  const untyped = entries.filter((entry) => entry.state === 'unsupported' && entry.opensIn)
  // The visibility rule also hides the internal folders, which still applies.
  const visible = new Set(filterVisibleAssetLibraryEntries(untyped.map((entry) => ({ ...entry, state: 'ready' }))).map((entry) => entry.id))
  return untyped.filter((entry) => visible.has(entry.id))
}

export interface LibraryQuery {
  search: string
  capability: LibraryCapabilityFilter
  scope: LibraryScopeFilter
  sort: AssetLibrarySortMode
}

export interface LibraryFilterOption<T extends string> {
  value: T
  label: string
  count: number
}

export const DEFAULT_LIBRARY_QUERY: LibraryQuery = { search: '', capability: 'all', scope: 'all', sort: 'date' }

const CAPABILITY_LABELS = new Map<string, string>(ASSET_LIBRARY_CAPABILITY_SECTIONS.map((s) => [s.capability, s.label]))

export function capabilityLabel(capability: AssetCapability | undefined): string {
  return (capability && CAPABILITY_LABELS.get(capability)) ?? 'Asset'
}

/** The entries to show, filtered and sorted. Type sort keeps the picker's scope → capability order. */
export function selectLibraryEntries(entries: LibraryEntry[], query: LibraryQuery): LibraryEntry[] {
  const inFilters = entries.filter((entry) => (
    (query.scope === 'all' || entry.sourceScope === query.scope)
    && (query.capability === 'all' || entry.capability === query.capability)
  ))
  const matches: LibraryEntry[] = [
    ...filterAssetLibraryScopeGroups(inFilters, query.search, query.sort)
      .flatMap((scopeGroup) => scopeGroup.entryGroups.flatMap((group) => group.entries)),
    ...sortAssetLibraryEntries(filterAssetLibraryEntries(untypedEntries(inFilters), query.search), 'name'),
  ]
  return query.sort === 'type' ? matches : sortAssetLibraryEntries(matches, query.sort)
}

/** Scope filter options with the number of visible entries in each (ignoring the other filters). */
export function libraryScopeOptions(entries: LibraryEntry[]): LibraryFilterOption<LibraryScopeFilter>[] {
  const visible = visibleEntries(entries)
  return [
    { value: 'all', label: 'All', count: visible.length },
    ...ASSET_LIBRARY_SOURCE_SCOPE_SECTIONS.map((section) => ({
      value: section.sourceScope,
      label: section.label,
      count: visible.filter((entry) => entry.sourceScope === section.sourceScope).length,
    })),
  ]
}

/** Capability filter options: "All", then each capability present in the library. */
export function libraryCapabilityOptions(entries: LibraryEntry[]): LibraryFilterOption<LibraryCapabilityFilter>[] {
  const visible = visibleEntries(entries)
  const present = ASSET_LIBRARY_CAPABILITY_SECTIONS
    .map((section) => ({
      value: section.capability as LibraryCapabilityFilter,
      label: section.label,
      count: visible.filter((entry) => entry.capability === section.capability).length,
    }))
    .filter((option) => option.count > 0)
  return [{ value: 'all', label: 'All types', count: visible.length }, ...present]
}

// The picker only lists entries with a known capability; count the same set,
// plus the files an extension page opens.
function visibleEntries(entries: LibraryEntry[]): LibraryEntry[] {
  return [...filterVisibleAssetLibraryEntries(entries).filter((entry) => entry.capability !== undefined), ...untypedEntries(entries)]
}
