import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'

import type { PageProjectRequest, PageProjectResult } from '../../src/shared/types/pageProjects'
import { assertPageExtensionId, failure, isInside, isLocked, SAVABLE_EXTENSIONS, WINDOWS_RESERVED_NAME } from './extension-pages'

// The projects of the extension pages: folders of files that keep their
// structure, under Projects/<extension id>/<project>/ in the workspace. They are
// out of the Library's folders, so a project's parts do not fill it, and
// `library.read` cannot reach them: a page only sees its own projects.
//
// Free of Electron imports, so the node tests can load it.

export const MAX_PROJECT_BYTES = 512 * 1024 * 1024
export const MAX_PROJECT_FILES = 2000
const MAX_PATH_LENGTH = 200

// One folder or file name. No leading dot: those are this module's own.
const NAME_PATTERN = /^[\p{L}\p{N}_](?:[\p{L}\p{N} ._()-]{0,98}[\p{L}\p{N}_)-])?$/u
/** A version being written. */
const STAGING_PREFIX = '.tmp-'
/** `.old-<time>-<project>`: the previous version of a project, while the new one takes its place. */
const PREVIOUS_PATTERN = /^\.old-(\d+)-(.+)$/

function assertName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name) || WINDOWS_RESERVED_NAME.test(name)) {
    throw new Error(`"${String(name)}" is not a valid ${what} name: use letters, digits, spaces and . _ - ( ) only`)
  }
  return name
}

function assertFilePath(path: unknown): string {
  if (typeof path !== 'string' || path.length > MAX_PATH_LENGTH) {
    throw new Error(`A file path is required, of ${MAX_PATH_LENGTH} characters at most`)
  }
  for (const part of path.split('/')) assertName(part, 'file or folder')
  return path
}

function assertWritable(path: unknown, bytes: unknown): { path: string; bytes: Uint8Array } {
  const safePath = assertFilePath(path)
  const extension = extname(safePath)
  if (!SAVABLE_EXTENSIONS.has(extension.slice(1).toLowerCase())) {
    throw new Error(`Pages can save ${[...SAVABLE_EXTENSIONS].join(', ')} files, not "${extension || safePath}"`)
  }
  if (!(bytes instanceof Uint8Array)) throw new Error(`"${safePath}" has no content`)
  return { path: safePath, bytes }
}

function assertSize(files: number, bytes: number): void {
  if (files > MAX_PROJECT_FILES) throw new Error(`A project can hold ${MAX_PROJECT_FILES} files at most`)
  if (bytes > MAX_PROJECT_BYTES) throw new Error('A project can hold 512 MB at most')
}

/** A lock by an antivirus or the indexer lasts a moment: worth waiting for. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (attempt === 6 || !isLocked(error)) throw error
      await new Promise((done) => setTimeout(done, attempt * 50))
    }
  }
}

/** Whether `path` is a real folder: a link could lead out of the project. */
async function isFolder(path: string): Promise<boolean> {
  return lstat(path).then((stats) => stats.isDirectory(), () => false)
}

/** The leftovers of a project's previous versions, last one first. */
async function previousVersions(root: string, name?: string): Promise<{ entry: string; project: string }[]> {
  return (await readdir(root).catch(() => [] as string[]))
    .map((entry) => ({ entry, match: PREVIOUS_PATTERN.exec(entry) }))
    .filter(({ match }) => match && (name === undefined || match[2].toLowerCase() === name.toLowerCase()))
    .sort((a, b) => Number(b.match![1]) - Number(a.match![1]))
    .map(({ entry, match }) => ({ entry, project: match![2] }))
}

/** Renamed first: a removal stopped halfway must never pass for a previous version. */
async function discard(root: string, entry: string): Promise<void> {
  const doomed = join(root, `${STAGING_PREFIX}${randomUUID()}`)
  await rename(join(root, entry), doomed)
  await rm(doomed, { recursive: true, force: true })
}

/** Ends what a crash interrupted. A leftover still in use waits for a later call: it must not block the page. */
async function recover(root: string): Promise<void> {
  for (const { entry, project } of await previousVersions(root)) {
    if (await isFolder(join(root, project))) await discard(root, entry).catch(() => {})
    else await renameWithRetry(join(root, entry), join(root, project)).catch(() => {})
  }
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (entry.startsWith(STAGING_PREFIX)) await rm(join(root, entry), { recursive: true, force: true }).catch(() => {})
  }
}

/** To the system's trash: a page's mistake must not cost the user's work. */
async function deleteProject(root: string, name: unknown, trash: (path: string) => Promise<void>): Promise<void> {
  const dir = await openProject(root, name)
  // The next call would take a leftover for the project to restore.
  for (const { entry } of await previousVersions(root, String(name))) await discard(root, entry)
  await trash(dir)
}

async function openProject(root: string, name: unknown): Promise<string> {
  const dir = join(root, assertName(name, 'project'))
  if (!await isFolder(dir)) throw new Error(`There is no project named "${String(name)}"`)
  return dir
}

async function listFiles(dir: string, prefix = ''): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    // Links are neither files nor folders here. A name a page could not write is not listed either.
    if (!NAME_PATTERN.test(entry.name)) continue
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...await listFiles(dir, path))
    else if (entry.isFile()) found.push({ path, size: (await stat(join(dir, path))).size })
  }
  return found
}

async function saveProject(root: string, name: unknown, files: unknown): Promise<void> {
  const dir = join(root, assertName(name, 'project'))
  if (!Array.isArray(files)) throw new Error('A project needs a list of files')
  const checked = files.map((file) => assertWritable(file?.path, file?.bytes))
  assertSize(checked.length, checked.reduce((total, file) => total + file.bytes.byteLength, 0))
  const seen = new Set<string>()
  for (const { path } of checked) {
    // Windows and macOS take both spellings for one file.
    const key = path.normalize('NFC').toLowerCase()
    if (seen.has(key)) throw new Error(`"${path}" is in the project twice`)
    seen.add(key)
  }

  const staging = join(root, `${STAGING_PREFIX}${randomUUID()}`)
  const previous = `.old-${Date.now()}-${String(name)}`
  try {
    await mkdir(staging, { recursive: true })
    for (const { path, bytes } of checked) {
      await mkdir(dirname(join(staging, path)), { recursive: true })
      await writeFile(join(staging, path), bytes)
    }
    const replaces = await isFolder(dir)
    if (replaces) await renameWithRetry(dir, join(root, previous))
    try {
      await renameWithRetry(staging, dir)
    } catch (error) {
      if (replaces) await renameWithRetry(join(root, previous), dir)
      throw error
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  // The new version is in place: a leftover is removed by a later call.
  await discard(root, previous).catch(() => {})
}

async function writeProjectFile(root: string, name: unknown, filePath: unknown, content: unknown): Promise<void> {
  const dir = join(root, assertName(name, 'project'))
  const { path, bytes } = assertWritable(filePath, content)
  await mkdir(dir, { recursive: true })
  await openProject(root, name)

  const key = path.toLowerCase()
  const others = (await listFiles(dir)).filter((file) => file.path.toLowerCase() !== key)
  assertSize(others.length + 1, others.reduce((total, file) => total + file.size, bytes.byteLength))

  // Folders are made one by one: an existing link must not be followed.
  let folder = dir
  for (const part of path.split('/').slice(0, -1)) {
    folder = join(folder, part)
    await mkdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    if (!await isFolder(folder)) throw new Error(`"${part}" is not a folder of this project`)
  }
  const staging = join(root, `${STAGING_PREFIX}${randomUUID()}`)
  try {
    await writeFile(staging, bytes)
    await renameWithRetry(staging, join(dir, path))
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {})
    throw error
  }
  // A change deep inside leaves the date of the project's folder as it was.
  const now = new Date()
  await utimes(dir, now, now)
}

async function run(root: string, request: PageProjectRequest, trash: (path: string) => Promise<void>): Promise<unknown> {
  switch (request.action) {
    case 'list': {
      const projects: { name: string; updatedAt: string }[] = []
      for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || !NAME_PATTERN.test(entry.name)) continue
        projects.push({ name: entry.name, updatedAt: (await stat(join(root, entry.name))).mtime.toISOString() })
      }
      return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    }
    case 'files':
      return listFiles(await openProject(root, request.name))
    case 'read': {
      const dir = await openProject(root, request.name)
      const path = assertFilePath(request.path)
      const file = await realpath(join(dir, path)).catch(() => null)
      if (!file || !isInside(await realpath(dir), file) || !(await stat(file)).isFile()) {
        throw new Error(`There is no "${path}" in this project`)
      }
      if ((await stat(file)).size > MAX_PROJECT_BYTES) throw new Error('This file is larger than 512 MB')
      return readFile(file)
    }
    case 'save':
      return saveProject(root, request.name, request.files)
    case 'write':
      return writeProjectFile(root, request.name, request.path, request.bytes)
    case 'delete':
      return deleteProject(root, request.name, trash)
    default:
      throw new Error('Unknown project action')
  }
}

/** What a call would write, before any check. */
export function projectBytes(request: PageProjectRequest): number {
  const size = (bytes: unknown): number => (bytes instanceof Uint8Array ? bytes.byteLength : 0)
  if (request.action === 'write') return size(request.bytes)
  if (request.action !== 'save' || !Array.isArray(request.files)) return 0
  return request.files.reduce((total: number, file) => total + size(file?.bytes), 0)
}

// One call at a time per extension: two saves must not swap folders together.
const queues = new Map<string, Promise<unknown>>()

/** Runs one project call of a page. The folder comes from the extension's own id, never from the page. */
export async function handlePageProject(
  workspaceDir: string,
  extensionId: unknown,
  request: PageProjectRequest,
  trash: (path: string) => Promise<void>,
): Promise<PageProjectResult> {
  try {
    const root = resolve(workspaceDir, 'Projects', assertPageExtensionId(extensionId))
    const result = (queues.get(root) ?? Promise.resolve()).then(async () => {
      await recover(root)
      return run(root, request, trash)
    })
    queues.set(root, result.catch(() => {}))
    return { success: true, result: await result }
  } catch (error) {
    return failure(error)
  }
}
