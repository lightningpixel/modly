import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Keeps extension pages from filling the disk. Chromium lets each page store
// as much as the disk can hold (IndexedDB, private files) and offers no way to
// lower that, so Modly measures the folders itself, asks the user past a limit,
// and closes a page that keeps writing: only that stops it.
//
// Free of Electron imports, so the node tests can load it.

const MB = 1024 * 1024
const GB = 1024 * MB

/** What a page may use before the user is asked, and what each yes adds. */
export const PAGE_DISK_STEP = 5 * GB
/** Free space the pages leave on a disk. */
export const DISK_RESERVE = 5 * GB
/** What a page may still write below the reserve, or after a no: enough to save ongoing work. */
export const SMALL_GROWTH = 100 * MB
/** What a page may still store while the question is on screen. */
export const GROWTH_WHILE_ASKING = GB

export type PageStopReason = 'refused' | 'not-answered' | 'disk-full'

export interface PageDiskHost {
  /** Bytes in the page's own browser storage. */
  storedBytes: (extensionId: string) => Promise<number>
  /** Bytes of the page's projects and Library files. */
  savedBytes: (extensionId: string) => Promise<number>
  freeBytes: (where: 'browser' | 'workspace') => Promise<number>
  getLimit: (extensionId: string) => number | undefined
  setLimit: (extensionId: string, bytes: number | undefined) => void
  /** Asks the user whether the page may use more. */
  ask: (extensionId: string, usedBytes: number) => Promise<boolean>
  stop: (extensionId: string, reason: PageStopReason) => void
}

/** The size of a folder; 0 if there is none. Links are not followed. */
export async function folderBytes(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const sizes = await Promise.all(entries.map((entry) => {
    if (entry.isDirectory()) return folderBytes(join(dir, entry.name))
    // A file can go away at any time: the page is running.
    return entry.isFile() ? lstat(join(dir, entry.name)).then((stats) => stats.size, () => 0) : 0
  }))
  return sizes.reduce((total, size) => total + size, 0)
}

export class PageDiskGuard {
  /** Last measure of the browser storage. */
  private stored = new Map<string, number>()
  /** Running count of the saved files: counting thousands of files at each save would be slow. */
  private saved = new Map<string, number>()
  private asking = new Map<string, { answer: Promise<boolean>; storedThen: number }>()
  /** Pages the user said no to, until Modly restarts, with what they stored then. */
  private refused = new Map<string, number>()
  /** Since the disk went below the reserve: what a page stored then, and what it saved since. */
  private storedBeforeLow = new Map<string, number>()
  private savedWhileLow = new Map<string, number>()

  private readonly host: PageDiskHost

  constructor(host: PageDiskHost) {
    this.host = host
  }

  /** Throws when a page may not save `bytes` more. */
  async allowSave(extensionId: string, bytes: number): Promise<void> {
    if (await this.host.freeBytes('workspace') - bytes < DISK_RESERVE) {
      const since = (this.savedWhileLow.get(extensionId) ?? 0) + bytes
      if (since > SMALL_GROWTH) throw new Error('Not enough disk space: Modly keeps 5 GB free')
      this.savedWhileLow.set(extensionId, since)
    } else {
      this.savedWhileLow.delete(extensionId)
    }

    while (await this.isOver(extensionId, bytes)) {
      if (this.refused.has(extensionId) || !await this.ask(extensionId)) {
        throw new Error('The user did not allow this page to use more disk space')
      }
    }
    this.saved.set(extensionId, (this.saved.get(extensionId) ?? 0) + bytes)
  }

  /** Measures the open pages, and stops the ones that store too much. */
  async check(openPages: readonly string[]): Promise<void> {
    if (openPages.length === 0) return
    const low = await this.host.freeBytes('browser') < DISK_RESERVE
    if (!low) this.storedBeforeLow.clear()

    for (const id of openPages) {
      const stored = await this.host.storedBytes(id)
      this.stored.set(id, stored)
      if (low) {
        if (!this.storedBeforeLow.has(id)) this.storedBeforeLow.set(id, stored)
        if (stored > this.storedBeforeLow.get(id)! + SMALL_GROWTH) {
          this.storedBeforeLow.set(id, stored)
          this.host.stop(id, 'disk-full')
          continue
        }
      }
      const refusedAt = this.refused.get(id)
      if (refusedAt !== undefined) {
        if (stored > refusedAt + SMALL_GROWTH) {
          // Counted from here next time: the user can open it again to get their work back.
          this.refused.set(id, stored)
          this.host.stop(id, 'refused')
        }
        continue
      }
      const question = this.asking.get(id)
      if (question) {
        if (stored > question.storedThen + GROWTH_WHILE_ASKING) this.host.stop(id, 'not-answered')
        continue
      }
      // Not awaited: the other pages are still watched while the user thinks.
      if (await this.isOver(id, 0)) void this.ask(id).then((allowed) => { if (!allowed) this.host.stop(id, 'refused') })
    }
  }

  /** The saved files changed in another way than a save: they are counted again when needed. */
  recount(extensionId: string): void {
    this.saved.delete(extensionId)
  }

  /** An uninstalled extension loses what the user granted it. */
  forget(extensionId: string): void {
    for (const map of [this.stored, this.saved, this.refused, this.storedBeforeLow, this.savedWhileLow]) map.delete(extensionId)
    if (this.host.getLimit(extensionId) !== undefined) this.host.setLimit(extensionId, undefined)
  }

  private used(extensionId: string): number {
    return (this.stored.get(extensionId) ?? 0) + (this.saved.get(extensionId) ?? 0)
  }

  private limit(extensionId: string): number {
    return this.host.getLimit(extensionId) ?? PAGE_DISK_STEP
  }

  private async isOver(extensionId: string, more: number): Promise<boolean> {
    if (this.saved.has(extensionId) && this.used(extensionId) + more <= this.limit(extensionId)) return false
    // The running count only grows, even when a file is replaced: count for real before asking.
    this.saved.set(extensionId, await this.host.savedBytes(extensionId))
    return this.used(extensionId) + more > this.limit(extensionId)
  }

  /** One question at a time per page, whatever asked for it. */
  private ask(extensionId: string): Promise<boolean> {
    const pending = this.asking.get(extensionId)
    if (pending) return pending.answer
    const used = this.used(extensionId)
    const answer = this.host.ask(extensionId, used).catch(() => false).then((allowed) => {
      this.asking.delete(extensionId)
      if (allowed) this.host.setLimit(extensionId, Math.max(this.limit(extensionId), this.used(extensionId)) + PAGE_DISK_STEP)
      else this.refused.set(extensionId, this.stored.get(extensionId) ?? 0)
      return allowed
    })
    this.asking.set(extensionId, { answer, storedThen: this.stored.get(extensionId) ?? 0 })
    return answer
  }
}

interface StorageDebugger {
  isAttached(): boolean
  attach(version: string): void
  sendCommand(method: string, params: object): Promise<unknown>
  on(event: 'message', listener: (event: unknown, method: string, params: unknown) => void): unknown
  on(event: 'detach', listener: () => void): unknown
}

/**
 * Finds the folders of a page's browser storage. Chromium numbers them
 * (`WebStorage/<bucket id>`), and only its debugging protocol tells whose they
 * are: its own index is locked while the app runs.
 */
export class PageStorageFolders {
  private folders = new Map<string, Set<string>>()
  private tracked = new Set<string>()
  private readonly protocol: StorageDebugger
  private readonly userData: string
  private readonly windowSite: () => string

  /** `windowSite`: the site of the app window, which each page's storage is tied to. */
  constructor(protocol: StorageDebugger, userData: string, windowSite: () => string) {
    this.protocol = protocol
    this.userData = userData
    this.windowSite = windowSite
    protocol.on('detach', () => this.tracked.clear())
    protocol.on('message', (_event, method, params) => {
      if (method !== 'Storage.storageBucketCreatedOrUpdated') return
      const { id, bucket } = (params as { bucketInfo: { id: string; bucket: { storageKey: string } } }).bucketInfo
      const extensionId = /^modly-ext:\/\/([a-z0-9-]+)\//.exec(bucket.storageKey)?.[1]
      if (!extensionId || !/^\d+$/.test(id)) return
      this.folders.set(extensionId, (this.folders.get(extensionId) ?? new Set()).add(id))
    })
  }

  async bytes(extensionId: string): Promise<number> {
    if (!this.protocol.isAttached()) this.protocol.attach('1.3')
    const storageKey = `modly-ext://${extensionId}/^0${this.windowSite()}`
    if (!this.tracked.has(storageKey)) {
      // Also reports the folders that exist already.
      await this.protocol.sendCommand('Storage.setStorageBucketTracking', { storageKey, enable: true })
      this.tracked.add(storageKey)
    }
    const sizes = await Promise.all([...this.folders.get(extensionId) ?? []]
      .map((id) => folderBytes(join(this.userData, 'WebStorage', id))))
    return sizes.reduce((total, size) => total + size, 0)
  }
}
