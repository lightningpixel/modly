import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { SCENE_MANIFEST_FILE_NAME } from './bounded-file-reader'

/**
 * Which local files the renderer may read (fs:readFileBase64) or list
 * (fs:listFiles). Reads can't be confined to one folder: people pick images
 * anywhere on their disk. So a path is allowed by where it came from instead
 * (GHSA-qxfr-hj5v-p352 finding 7):
 *
 * - the file type must be one the app reads: images, prompt text files, and a
 *   scene manifest inside the workspace. Keys, configs or databases are never
 *   readable, whatever the path;
 * - and the path must be in the workspace (where Modly writes its results), or
 *   picked by the user in one of Modly's dialogs or dropped on the window
 *   (recorded here by the main process, and remembered across restarts), or
 *   approved by the user in a one-time prompt, for example a file referenced by
 *   a saved workflow. A refusal holds until the app restarts.
 *
 * A folder grant covers the folder's own files, not its subfolders: nothing in
 * the app reads deeper (For Each lists and reads one level), and allowing a
 * folder must not open everything below it.
 *
 * Containment is lexical on purpose: a folder linked into the workspace stays
 * readable through its workspace path.
 */

export type FileUse = 'read' | 'list'

type GrantKind = 'file' | 'dir'

/** What the renderer reads through fs:readFileBase64: images and prompt text files. */
const READABLE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'txt', 'md', 'prompt'])

/** Default for FileAccessOptions.maxGrants: keeps the file small. */
const MAX_GRANTS = 5000

export const FILE_ACCESS_DENIED = 'Modly was not allowed to open this file'

export type FileAccessOptions = {
  /** JSON file where the user's grants are remembered. */
  storePath: string
  getWorkspaceDir: () => string | undefined
  /** Asks the user whether Modly may open this path. */
  confirm: (filePath: string, use: FileUse) => Promise<boolean>
  /** Defaults to the current platform. Paths compare case-insensitively on Windows. */
  platform?: NodeJS.Platform
  /** Oldest grants are forgotten past this many. */
  maxGrants?: number
}

export type AuthorizeOptions = {
  /**
   * false for reads the user didn't start (previews, lists shown on screen):
   * an unknown path then fails without a prompt, so opening a page never
   * stacks dialogs. Only ever reduces what is allowed.
   */
  ask?: boolean
}

export type FileAccess = {
  /** Returns the normalized absolute path when allowed, throws otherwise. */
  authorize: (unsafePath: unknown, use: FileUse, options?: AuthorizeOptions) => Promise<string>
  /** Records a file or folder the user picked or dropped. */
  grant: (target: unknown, kind: GrantKind) => void
}

export function createFileAccess(options: FileAccessOptions): FileAccess {
  const isWindows = (options.platform ?? process.platform) === 'win32'
  const p = isWindows ? path.win32 : path.posix
  const keyOf = (absolute: string): string => (isWindows ? absolute.toLowerCase() : absolute)

  const grants = loadGrants()
  const deniedThisSession = new Set<string>()
  const pendingPrompts = new Map<string, Promise<boolean>>()
  // One prompt at a time, so a burst of requests can't stack dialogs.
  let promptQueue: Promise<unknown> = Promise.resolve()

  function loadGrants(): Map<string, { path: string; kind: GrantKind }> {
    const loaded = new Map<string, { path: string; kind: GrantKind }>()
    try {
      const parsed = JSON.parse(readFileSync(options.storePath, 'utf-8')) as { grants?: unknown }
      if (!Array.isArray(parsed.grants)) return loaded
      for (const entry of parsed.grants) {
        const grantPath = (entry as { path?: unknown })?.path
        const kind = (entry as { kind?: unknown })?.kind
        if (typeof grantPath === 'string' && p.isAbsolute(grantPath) && (kind === 'file' || kind === 'dir')) {
          const normalized = p.resolve(grantPath)
          loaded.set(`${kind}:${keyOf(normalized)}`, { path: normalized, kind })
        }
      }
    } catch {
      // No file yet, or unreadable: start with no grants.
    }
    return loaded
  }

  function saveGrants(): void {
    try {
      mkdirSync(p.dirname(options.storePath), { recursive: true })
      const temporary = `${options.storePath}.tmp`
      writeFileSync(temporary, JSON.stringify({ grants: [...grants.values()] }, null, 2), 'utf-8')
      renameSync(temporary, options.storePath)
    } catch {
      // The grant still holds for this session.
    }
  }

  function isInside(child: string, parent: string): boolean {
    const relative = p.relative(parent, child)
    if (relative === '') return true
    return relative.split(p.sep)[0] !== '..' && !p.isAbsolute(relative)
  }

  function inWorkspace(absolute: string): boolean {
    const workspaceDir = options.getWorkspaceDir()
    if (!workspaceDir || !p.isAbsolute(workspaceDir)) return false
    return isInside(keyOf(absolute), keyOf(p.resolve(workspaceDir)))
  }

  function isGranted(absolute: string, use: FileUse): boolean {
    const key = keyOf(absolute)
    if (use === 'list') return grants.has(`dir:${key}`)
    // A file the user chose, or one directly inside a folder they chose.
    return grants.has(`file:${key}`) || grants.has(`dir:${keyOf(p.dirname(absolute))}`)
  }

  function checkType(absolute: string, use: FileUse): void {
    if (use === 'list') return
    if (p.basename(absolute).toLowerCase() === SCENE_MANIFEST_FILE_NAME) {
      if (inWorkspace(absolute)) return
      throw new Error('Modly only opens scene manifests from the workspace')
    }
    const extension = p.extname(absolute).slice(1).toLowerCase()
    if (!READABLE_EXTENSIONS.has(extension)) {
      throw new Error(`Modly does not open .${extension || '(none)'} files here`)
    }
  }

  function remember(absolute: string, kind: GrantKind): void {
    const key = `${kind}:${keyOf(absolute)}`
    // Re-adding moves the grant to the end, so the oldest go first.
    grants.delete(key)
    grants.set(key, { path: absolute, kind })
    while (grants.size > (options.maxGrants ?? MAX_GRANTS)) {
      const oldest = grants.keys().next().value
      if (oldest === undefined) break
      grants.delete(oldest)
    }
    saveGrants()
  }

  function normalize(unsafePath: unknown): string {
    if (typeof unsafePath !== 'string' || unsafePath.trim() === '') {
      throw new Error('A file path is required')
    }
    if (unsafePath.includes('\0')) throw new Error('Invalid file path')
    if (!p.isAbsolute(unsafePath)) throw new Error('An absolute file path is required')
    return p.resolve(unsafePath)
  }

  function ask(absolute: string, use: FileUse): Promise<boolean> {
    const key = `${use}:${keyOf(absolute)}`
    const pending = pendingPrompts.get(key)
    if (pending) return pending
    const answer = promptQueue
      .then(() => options.confirm(absolute, use))
      .then((allowed) => allowed === true, () => false)
    promptQueue = answer
    pendingPrompts.set(key, answer)
    void answer.finally(() => pendingPrompts.delete(key))
    return answer
  }

  return {
    async authorize(unsafePath, use, authorizeOptions = {}) {
      const absolute = normalize(unsafePath)
      checkType(absolute, use)
      if (inWorkspace(absolute) || isGranted(absolute, use)) return absolute

      const deniedKey = `${use}:${keyOf(absolute)}`
      if (authorizeOptions.ask === false || deniedThisSession.has(deniedKey)) throw new Error(FILE_ACCESS_DENIED)
      if (!(await ask(absolute, use))) {
        deniedThisSession.add(deniedKey)
        throw new Error(FILE_ACCESS_DENIED)
      }
      remember(absolute, use === 'list' ? 'dir' : 'file')
      return absolute
    },

    grant(target, kind) {
      if (typeof target !== 'string' || !p.isAbsolute(target) || target.includes('\0')) return
      const absolute = p.resolve(target)
      deniedThisSession.delete(`${kind === 'dir' ? 'list' : 'read'}:${keyOf(absolute)}`)
      remember(absolute, kind)
    },
  }
}
