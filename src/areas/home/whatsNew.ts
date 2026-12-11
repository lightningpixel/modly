import releaseNotesRaw from './releaseNotes.json' with { type: 'json' }

export interface ReleaseNoteEntry {
  version: string
  date?: string
  title: string
  summary: string
  highlights: readonly string[]
}

export interface ResolvedReleaseNotes {
  version: string
  date?: string
  title: string
  summary: string
  highlights: readonly string[]
  hasBundledNotes: boolean
  releaseUrl: string
}

export const DOCS_URL = 'https://modly3d.app'
export const DISCORD_URL = 'https://discord.gg/BvjDCvS3yr'
export const RELEASES_URL = 'https://github.com/lightningpixel/modly/releases'

export const WHATS_NEW_STORAGE_KEY = 'modly.whatsNew.seenVersion'

export const RELEASE_NOTES: readonly ReleaseNoteEntry[] = releaseNotesRaw as ReleaseNoteEntry[]

export type StorageLike = Pick<globalThis.Storage, 'getItem' | 'setItem'>

export interface WhatsNewSession {
  highlightedVersion: string | null
  dismissedVersion: string | null
}

export function createWhatsNewSession(): WhatsNewSession {
  return { highlightedVersion: null, dismissedVersion: null }
}

// Module-scoped session state keeps React 18 StrictMode's dev double-mount from
// collapsing the panel on the same launch right after marking it seen in storage.
const defaultSession: WhatsNewSession = createWhatsNewSession()

function defaultStorage(): StorageLike | undefined {
  try { return globalThis.localStorage } catch { return undefined }
}

/** Trim whitespace and strip a leading "v"/"V" prefix (e.g. "v0.5.2" -> "0.5.2"). */
export function normalizeVersion(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.trim().replace(/^v/i, '')
}

export function githubReleaseUrl(version: string): string {
  const normalized = normalizeVersion(version)
  return normalized ? `${RELEASES_URL}/tag/v${encodeURIComponent(normalized)}` : RELEASES_URL
}

interface ParsedSemver {
  core: [number, number, number]
  prerelease: string[]
}

function parseSemver(version: string): ParsedSemver | null {
  const normalized = normalizeVersion(version).split('+')[0]
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(normalized)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/**
 * Semver comparison: >0 if a > b, <0 if a < b, 0 if equal.
 * Falls back to lexicographic comparison for non-semver strings.
 */
export function compareVersions(a: string, b: string): number {
  const na = normalizeVersion(a)
  const nb = normalizeVersion(b)
  if (na === nb) return 0

  const pa = parseSemver(na)
  const pb = parseSemver(nb)
  if (!pa || !pb) return na.localeCompare(nb)

  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i]
  }

  // A release without prerelease tags is newer than one with prerelease tags (0.5.2 > 0.5.2-rc.1).
  if (pa.prerelease.length === 0 && pb.prerelease.length > 0) return 1
  if (pa.prerelease.length > 0 && pb.prerelease.length === 0) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const idA = pa.prerelease[i]
    const idB = pb.prerelease[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    if (idA === idB) continue
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) return Number(idA) - Number(idB)
    if (numA !== numB) return numA ? -1 : 1
    return idA.localeCompare(idB)
  }
  return 0
}

/**
 * True when `installed` should be treated as a newly updated version compared
 * to the last seen version in storage (including first launch before any version
 * was recorded). Downgrades return false.
 */
export function isNewerVersion(installed: string, seen: string | null): boolean {
  const normalizedInstalled = normalizeVersion(installed)
  if (!normalizedInstalled) return false
  const normalizedSeen = normalizeVersion(seen)
  if (!normalizedSeen) return true
  if (normalizedInstalled === normalizedSeen) return false
  return compareVersions(normalizedInstalled, normalizedSeen) > 0
}

export function readSeenVersion(storage: StorageLike | undefined = defaultStorage()): string | null {
  try {
    const value = normalizeVersion(storage?.getItem(WHATS_NEW_STORAGE_KEY))
    return value || null
  } catch {
    return null
  }
}

export function writeSeenVersion(version: string, storage: StorageLike | undefined = defaultStorage()): void {
  const normalized = normalizeVersion(version)
  if (!normalized) return
  try { storage?.setItem(WHATS_NEW_STORAGE_KEY, normalized) } catch { /* private mode / quota */ }
}

/**
 * Determine whether the What's New panel should open highlighted & expanded for
 * `installedVersion`, and immediately persist that version as seen so subsequent
 * launches start collapsed.
 */
export function claimWhatsNewHighlight(
  installedVersion: string,
  storage: StorageLike | undefined = defaultStorage(),
  session: WhatsNewSession = defaultSession,
): boolean {
  const normalized = normalizeVersion(installedVersion)
  if (!normalized) return false
  if (session.dismissedVersion === normalized) return false
  if (session.highlightedVersion === normalized) return true

  const seen = readSeenVersion(storage)
  if (!isNewerVersion(normalized, seen)) return false

  writeSeenVersion(normalized, storage)
  session.highlightedVersion = normalized
  return true
}

/** Mark the highlighted state as collapsed/dismissed for the current launch. */
export function dismissWhatsNewHighlight(
  installedVersion: string,
  storage: StorageLike | undefined = defaultStorage(),
  session: WhatsNewSession = defaultSession,
): void {
  const normalized = normalizeVersion(installedVersion)
  if (!normalized) return
  if (isNewerVersion(normalized, readSeenVersion(storage))) {
    writeSeenVersion(normalized, storage)
  }
  if (session.highlightedVersion === normalized) {
    session.highlightedVersion = null
  }
  session.dismissedVersion = normalized
}

export function resolveReleaseNotes(
  installedVersion: string,
  catalog: readonly ReleaseNoteEntry[] = RELEASE_NOTES,
): ResolvedReleaseNotes {
  const normalized = normalizeVersion(installedVersion)
  const releaseUrl = githubReleaseUrl(normalized)
  const match = normalized
    ? catalog.find((entry) => normalizeVersion(entry.version) === normalized)
    : undefined

  if (match) {
    return {
      version: normalized,
      date: match.date,
      title: match.title,
      summary: match.summary,
      highlights: match.highlights,
      hasBundledNotes: true,
      releaseUrl,
    }
  }

  return {
    version: normalized,
    title: normalized ? `Updated to v${normalized}` : "What's new in Modly",
    summary: normalized
      ? `You are running Modly v${normalized}. Open the release notes on GitHub to see every change in this build.`
      : 'Open the release notes on GitHub to see the latest changes.',
    highlights: [],
    hasBundledNotes: false,
    releaseUrl,
  }
}
