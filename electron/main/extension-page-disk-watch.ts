import { app, dialog, type BrowserWindow } from 'electron'
import { readFile, statfs } from 'node:fs/promises'
import { join } from 'node:path'

import { folderBytes, PageDiskGuard, PageStorageFolders } from './extension-page-disk'
import { EXTENSION_PAGE_SCHEME } from './extension-pages'
import { logger } from './logger'
import { getSettings, setSettings } from './settings-store'

const CHECK_EVERY_MS = 2000

/** Starts watching the disk use of the open extension pages. */
export function watchPageDiskUse(getWindow: () => BrowserWindow | null): PageDiskGuard {
  const userData = app.getPath('userData')
  const byWindow = new WeakMap<BrowserWindow, PageStorageFolders>()

  function foldersOf(window: BrowserWindow): PageStorageFolders {
    const known = byWindow.get(window)
    if (known) return known
    const { webContents } = window
    const folders = new PageStorageFolders(webContents.debugger, userData, () => {
      const url = new URL(webContents.getURL())
      return `${url.protocol}//${url.hostname}`
    })
    byWindow.set(window, folders)
    return folders
  }

  const guard = new PageDiskGuard({
    storedBytes: async (id) => {
      const window = getWindow()
      return window ? foldersOf(window).bytes(id) : 0
    },
    savedBytes: async (id) => {
      const { workspaceDir } = getSettings(userData)
      const sizes = await Promise.all(['Projects', 'Exports'].map((root) => folderBytes(join(workspaceDir, root, id))))
      return sizes[0] + sizes[1]
    },
    freeBytes: async (where) => {
      const disk = await statfs(where === 'browser' ? userData : getSettings(userData).workspaceDir).catch(() => null)
      return disk ? disk.bavail * disk.bsize : Infinity
    },
    getLimit: (id) => getSettings(userData).pageDiskLimits?.[id],
    setLimit: (id, bytes) => {
      const { [id]: _previous, ...others } = getSettings(userData).pageDiskLimits ?? {}
      setSettings(userData, { pageDiskLimits: bytes === undefined ? others : { ...others, [id]: bytes } })
    },
    ask: async (id, usedBytes) => {
      const window = getWindow()
      if (!window) return false
      const { response } = await dialog.showMessageBox(window, {
        type:      'warning',
        message:   `"${await pageName(id)}" is using ${(usedBytes / 1024 ** 3).toFixed(1)} GB of disk space.`,
        detail:    'Allow this page to use 5 GB more? Otherwise it can no longer save, and it may be closed: changes it has not saved would be lost.',
        buttons:   ['Don\'t allow', 'Allow 5 GB more'],
        defaultId: 0,
        cancelId:  0,
        noLink:    true,
      })
      return response === 1
    },
    stop: (id, reason) => {
      logger.warn(`[Extension page] ${id} closed: ${reason}`)
      getWindow()?.webContents.send('extensions:pageStopped', { extensionId: id, reason })
    },
  })

  async function pageName(id: string): Promise<string> {
    try {
      const manifest = JSON.parse(await readFile(join(getSettings(userData).extensionsDir, id, 'manifest.json'), 'utf-8')) as { name?: unknown }
      return typeof manifest.name === 'string' ? manifest.name.replace(/[\s\p{C}]+/gu, ' ').slice(0, 60) : id
    } catch {
      return id
    }
  }

  async function check(): Promise<void> {
    try {
      const frames = getWindow()?.webContents.mainFrame.frames ?? []
      await guard.check([...new Set(frames
        .filter((frame) => frame.url.startsWith(`${EXTENSION_PAGE_SCHEME}://`))
        .map((frame) => new URL(frame.url).hostname))])
    } catch (error) {
      logger.warn(`[Extension page] Could not measure the disk use: ${String(error)}`)
    }
    setTimeout(check, CHECK_EVERY_MS)
  }
  void check()
  return guard
}
