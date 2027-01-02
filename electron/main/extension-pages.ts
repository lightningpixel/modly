import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, isAbsolute, sep } from 'node:path'

import { assertSafeExtensionEntry, resolvePathWithinRoot } from './extension-path-guard'
import { listWorkspaceAssetLibrary, normalizeWorkspaceAssetPath } from './artifact-registry-service'
import type { AssetLibraryListResult } from '../../src/shared/types/assetLibrary'
import { EXTENSION_PAGE_CLEAR_HTML, EXTENSION_PAGE_CLEAR_SCRIPT } from './extension-page-clear-script'
import { EXTENSION_PAGE_HOST_SCRIPT } from './extension-page-host-script'

// Page extensions (`"type": "page"`) add a page to the sidebar. Where a process
// extension runs in a worker, a page runs in an iframe served from its own
// origin, modly-ext://<extension id>/. So it has no access to the app's DOM,
// to window.electron or to the backend: it reaches Modly only through the
// messages of the host script (see docs/page-extensions.md).
//
// Free of Electron imports, so the node tests can load it. The protocol itself
// is registered in extension-pages-protocol.ts.

export const EXTENSION_PAGE_SCHEME = 'modly-ext'
/** Served by Modly in every page's origin, over any file of the extension. */
export const HOST_SCRIPT_PATH = '/__modly/host.js'

// The id is the host of the page's URL, which is stricter than a folder name: a
// host ending in a number is read as an IP address, and dots split labels.
const PAGE_EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/
/** SVG path data only: it ends up in the `d` attribute of the sidebar icon. */
const ICON_PATTERN = /^[MmLlHhVvCcSsQqTtAaZz0-9\s,.eE+-]{1,2000}$/
/** A model extension a page runs: the ids of extension-path-guard.ts. */
const USES_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/
/** A file type a page opens: `glb`, without the dot. */
const OPENS_PATTERN = /^[a-z0-9]{1,10}$/

export interface PageManifest {
  id?: unknown
  type?: unknown
  entry?: unknown
  icon?: unknown
  opens?: unknown
  keepAlive?: unknown
  uses?: unknown
  nodes?: unknown
}

export function assertPageExtensionId(id: unknown): string {
  if (typeof id !== 'string' || !PAGE_EXTENSION_ID_PATTERN.test(id)) {
    throw new Error(
      `manifest.json: page extension id "${String(id)}" must start with a letter and use only `
      + 'lowercase letters, digits and hyphens',
    )
  }
  // Settings and stores are objects keyed by id: "constructor" would read what every object has.
  if (id in {}) throw new Error(`manifest.json: page extension id "${id}" is reserved`)
  return id
}

/** Checks what a page extension declares and returns its entry file. */
export function validatePageManifest(manifest: PageManifest): string {
  assertPageExtensionId(manifest.id)
  const entry = assertSafeExtensionEntry(manifest.entry ?? 'index.html')
  if (extname(entry).toLowerCase() !== '.html') {
    throw new Error(`manifest.json: page entry "${entry}" must be an .html file`)
  }
  if (manifest.icon !== undefined && (typeof manifest.icon !== 'string' || !ICON_PATTERN.test(manifest.icon))) {
    throw new Error('manifest.json: "icon" must be the path data of a 24x24 stroked SVG icon')
  }
  if (manifest.opens !== undefined && !(Array.isArray(manifest.opens)
    && manifest.opens.every((type) => typeof type === 'string' && OPENS_PATTERN.test(type)))) {
    throw new Error('manifest.json: "opens" must list file extensions in lowercase, without the dot, like ["glb"]')
  }
  if (manifest.keepAlive !== undefined && typeof manifest.keepAlive !== 'boolean') {
    throw new Error('manifest.json: "keepAlive" must be true or false')
  }
  if (manifest.uses !== undefined && !(Array.isArray(manifest.uses) && manifest.uses.length <= 10
    && manifest.uses.every((id) => typeof id === 'string' && USES_PATTERN.test(id)))) {
    throw new Error('manifest.json: "uses" must list the ids of 10 model extensions at most, like ["trellis2"]')
  }
  if (Array.isArray(manifest.nodes) && manifest.nodes.length > 0) {
    throw new Error('manifest.json: a page extension cannot declare nodes; ship them as a model or process extension')
  }
  return entry
}

// ─── Serving the page's files ─────────────────────────────────────────────────

// Everything the page loads comes from its own folder: no remote script, no
// request to the network or to Modly's API. 'unsafe-inline' is for styles only.
export const EXTENSION_PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'none'",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.glb': 'model/gltf-binary',
}

export interface ExtensionPageResponse {
  status: number
  body: Uint8Array | string | null
  headers: Record<string, string>
}

function pageResponse(status: number, body: ExtensionPageResponse['body'], contentType = 'text/plain'): ExtensionPageResponse {
  return {
    status,
    body,
    headers: {
      'content-type': contentType,
      'content-security-policy': EXTENSION_PAGE_CSP,
      'x-content-type-options': 'nosniff',
      // A linked local folder is edited while Modly runs.
      'cache-control': 'no-store',
    },
  }
}

export function isInside(root: string, target: string): boolean {
  const back = relative(root, target)
  return back !== '' && back !== '..' && !back.startsWith(`..${sep}`) && !isAbsolute(back)
}

/**
 * Answers a modly-ext:// request. The root of the URL is the folder of the
 * manifest's entry file, so a page built into `ui/` never exposes the rest of
 * the extension. `findExtensionDir` returns the installed folder of an id.
 */
export async function respondToExtensionPageRequest(
  requestUrl: string,
  findExtensionDir: (extensionId: string) => string | null,
): Promise<ExtensionPageResponse> {
  try {
    const url = new URL(requestUrl)
    if (url.protocol !== `${EXTENSION_PAGE_SCHEME}:`) return pageResponse(400, null)
    const extensionId = assertPageExtensionId(url.hostname)
    if (url.pathname === HOST_SCRIPT_PATH) {
      return pageResponse(200, EXTENSION_PAGE_HOST_SCRIPT, CONTENT_TYPES['.js'])
    }
    // Served without the extension's folder: they run once it is uninstalled.
    if (url.pathname === '/__modly/clear.html') return pageResponse(200, EXTENSION_PAGE_CLEAR_HTML, CONTENT_TYPES['.html'])
    if (url.pathname === '/__modly/clear.js') return pageResponse(200, EXTENSION_PAGE_CLEAR_SCRIPT, CONTENT_TYPES['.js'])

    const extensionDir = findExtensionDir(extensionId)
    if (!extensionDir) return pageResponse(404, null)
    // Read on each request: manifest.json can change on disk after install.
    const manifest = JSON.parse(await readFile(join(extensionDir, 'manifest.json'), 'utf-8')) as PageManifest
    if (manifest.type !== 'page') return pageResponse(404, null)
    const entry = join(extensionDir, validatePageManifest(manifest))

    const requested = decodeURIComponent(url.pathname).replace(/^\/+/, '') || basename(entry)
    if (requested.includes('\0') || requested.split(/[\\/]/).some((part) => part.startsWith('.'))) {
      return pageResponse(404, null)
    }
    // A repository can hold links: what counts is where the file really is.
    const root = await realpath(dirname(entry))
    const file = await realpath(resolvePathWithinRoot(root, requested))
    if (!isInside(root, file)) return pageResponse(404, null)
    const contentType = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    return pageResponse(200, await readFile(file), contentType)
  } catch {
    return pageResponse(404, null)
  }
}

// ─── Library access for the pages ─────────────────────────────────────────────

export const MAX_PAGE_ASSET_BYTES = 512 * 1024 * 1024
/** What a page may write: assets and data, nothing the OS would run. */
export const SAVABLE_EXTENSIONS = new Set([
  'glb', 'obj', 'stl', 'ply', 'splat', 'vox', 'bvh', 'npz', 'json', 'txt', 'png', 'jpg', 'jpeg', 'webp',
])
const ASSET_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,118}[\p{L}\p{N}]$/u
export const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i

export type PageAssetReadResult = { success: true, bytes: Uint8Array } | { success: false, error: string }
export type PageAssetSaveResult = { success: true, workspacePath: string } | { success: false, error: string }

export interface PageAssetSaveRequest {
  extensionId: string
  name: string
  bytes: Uint8Array
  /** Replaces the page's own file of that name; otherwise a free name is used. */
  overwrite?: boolean
}

/** The error a page gets. The system's own messages hold full disk paths, so a page never sees them. */
export function failure(error: unknown): { success: false, error: string } {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException
  if (!syscall) return { success: false, error: error instanceof Error ? error.message : String(error) }
  console.warn('[Extension page]', error)
  if (code === 'ENOSPC') return { success: false, error: 'The disk is full' }
  if (isLocked(error)) return { success: false, error: 'A file is in use by another program: try again' }
  return { success: false, error: `The file system refused this (${code})` }
}

/** Windows refuses to move or remove what an antivirus, the indexer or another program reads. */
export function isLocked(error: unknown): boolean {
  return ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException)?.code ?? '')
}

/** The Library's assets, plus the files it has no type for: a page can have its own formats. */
export async function listPageAssets(workspaceDir: string): Promise<AssetLibraryListResult> {
  const listed = await listWorkspaceAssetLibrary({ workspaceDir, includeUnsupported: true })
  if (listed.success) return listed
  console.warn('[Extension page]', listed.error.message)
  return { success: false, error: { ...listed.error, message: 'The Library could not be read' } }
}

/** The bytes of a Library asset (a path under Workflows/ or Exports/). */
export async function readPageAsset(workspaceDir: string, workspacePath: unknown): Promise<PageAssetReadResult> {
  try {
    if (typeof workspacePath !== 'string') throw new Error('An asset path is required')
    const { absolutePath } = normalizeWorkspaceAssetPath(workspaceDir, workspacePath)
    const stats = await stat(absolutePath).catch(() => null)
    if (!stats?.isFile()) throw new Error('This asset no longer exists')
    if (stats.size > MAX_PAGE_ASSET_BYTES) throw new Error('This asset is larger than 512 MB')
    return { success: true, bytes: await readFile(absolutePath) }
  } catch (error) {
    return failure(error)
  }
}

/** Writes a page's asset to Exports/<extension id>/, where the Library lists it. */
export async function savePageAsset(workspaceDir: string, request: PageAssetSaveRequest): Promise<PageAssetSaveResult> {
  try {
    const extensionId = assertPageExtensionId(request?.extensionId)
    const { name, bytes, overwrite } = request
    if (typeof name !== 'string' || !ASSET_NAME_PATTERN.test(name) || WINDOWS_RESERVED_NAME.test(name)) {
      throw new Error('Use a plain file name, with letters, digits, spaces and . _ - ( ) only')
    }
    const extension = extname(name)
    if (!SAVABLE_EXTENSIONS.has(extension.slice(1).toLowerCase())) {
      throw new Error(`Pages can save ${[...SAVABLE_EXTENSIONS].join(', ')} files, not "${extension || name}"`)
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('The asset has no content')
    if (bytes.byteLength > MAX_PAGE_ASSET_BYTES) throw new Error('The asset is larger than 512 MB')

    const folder = `Exports/${extensionId}`
    const dir = normalizeWorkspaceAssetPath(workspaceDir, folder).absolutePath
    await mkdir(dir, { recursive: true })

    if (overwrite === true) {
      // Written aside then swapped in, so a failure never leaves half a file.
      const temporary = join(dir, `.${name}.tmp`)
      try {
        await writeFile(temporary, bytes)
        await rename(temporary, join(dir, name))
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
      return { success: true, workspacePath: `${folder}/${name}` }
    }

    const stem = name.slice(0, name.length - extension.length)
    for (let n = 1; n <= 999; n++) {
      const candidate = n === 1 ? name : `${stem}-${n}${extension}`
      try {
        await writeFile(join(dir, candidate), bytes, { flag: 'wx' })
        return { success: true, workspacePath: `${folder}/${candidate}` }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    throw new Error('Could not find a free file name for this asset')
  } catch (error) {
    return failure(error)
  }
}
