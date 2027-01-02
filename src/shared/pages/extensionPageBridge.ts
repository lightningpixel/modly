import type { AssetLibraryListResult } from '../types/assetLibrary'
import type { PageProjectRequest, PageProjectResult } from '../types/pageProjects'
import type { PageTaskRequest, PageTaskResult } from '../types/pageTasks'

// The app's side of `window.modly`: answers the calls an extension page makes.
// The page is untrusted input, so each call is checked here, and again in main
// for paths, names and sizes. Free of React and Electron, for the node tests.

/** Bumped when a call changes; 0 while the API is experimental. */
export const PAGE_API_VERSION = 0

/** A Library asset as pages see it. */
export interface PageLibraryAsset {
  path: string
  name: string
  /** 'mesh', 'rigged-mesh', 'animation-motion'…; null for a file the Library has no type for. */
  kind: string | null
  updatedAt: string | null
}

export interface PageBridgeHost {
  list: () => Promise<AssetLibraryListResult>
  read: (path: string) => Promise<{ success: true; bytes: Uint8Array } | { success: false; error: string }>
  save: (request: { extensionId: string; name: string; bytes: Uint8Array; overwrite: boolean }) =>
    Promise<{ success: true; workspacePath: string } | { success: false; error: string }>
  project: (extensionId: string, request: PageProjectRequest) => Promise<PageProjectResult>
  task: (extensionId: string, request: PageTaskRequest) => Promise<PageTaskResult>
}

export type PageReply = { id: number } & ({ result: unknown } | { error: string })

/** The project call behind a method name; null for any other method. */
function projectRequest(method: unknown, { name, path, bytes, files }: Record<string, unknown>): PageProjectRequest | null {
  switch (method) {
    case 'projects.list':   return { action: 'list' }
    case 'projects.files':  return { action: 'files', name }
    case 'projects.read':   return { action: 'read', name, path }
    case 'projects.save':   return { action: 'save', name, files }
    case 'projects.write':  return { action: 'write', name, path, bytes }
    case 'projects.delete': return { action: 'delete', name }
    default:                return null
  }
}

/** The task call behind a method name; null for any other method. */
function taskRequest(method: unknown, { model, image, prompt, params, id }: Record<string, unknown>): PageTaskRequest | null {
  switch (method) {
    case 'tasks.available': return { action: 'available' }
    case 'tasks.list':      return { action: 'list' }
    case 'tasks.run':       return { action: 'run', model, image, prompt, params }
    case 'tasks.cancel':    return { action: 'cancel', id }
    default:                return null
  }
}

async function run(extensionId: string, method: unknown, params: Record<string, unknown>, host: PageBridgeHost): Promise<unknown> {
  const project = projectRequest(method, params)
  const task = taskRequest(method, params)
  if (project || task) {
    const done = project ? await host.project(extensionId, project) : await host.task(extensionId, task!)
    if (!done.success) throw new Error(done.error)
    return done.result
  }
  switch (method) {
    case 'library.list': {
      const listed = await host.list()
      if (!listed.success) throw new Error(listed.error.message)
      return listed.entries.map((entry): PageLibraryAsset => ({
        path: entry.workspacePath,
        name: entry.displayName,
        kind: entry.capability ?? null,
        updatedAt: entry.updatedAt ?? null,
      }))
    }
    case 'library.read': {
      if (typeof params.path !== 'string') throw new Error('library.read needs a path')
      const read = await host.read(params.path)
      if (!read.success) throw new Error(read.error)
      return read.bytes
    }
    case 'library.save': {
      const { name, bytes, overwrite } = params
      if (typeof name !== 'string') throw new Error('library.save needs a file name')
      if (!(bytes instanceof Uint8Array)) throw new Error('library.save needs bytes')
      // The folder comes from the extension's own id, never from the page.
      const saved = await host.save({ extensionId, name, bytes, overwrite: overwrite === true })
      if (!saved.success) throw new Error(saved.error)
      return { path: saved.workspacePath }
    }
    default:
      throw new Error(`Modly has no page call named "${String(method)}"`)
  }
}

/** Runs one message of a page; null when it isn't a call at all. */
export async function answerPageCall(extensionId: string, message: unknown, host: PageBridgeHost): Promise<PageReply | null> {
  const { id, method, params } = (message ?? {}) as { id?: unknown; method?: unknown; params?: unknown }
  if (typeof id !== 'number') return null
  try {
    return { id, result: await run(extensionId, method, (params ?? {}) as Record<string, unknown>, host) }
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) }
  }
}
