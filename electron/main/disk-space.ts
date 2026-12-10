/**
 * Disk space inspection for Modly storage directories (models, workspace).
 *
 * Deliberately free of electron imports so unit tests can load it directly.
 */

import { existsSync } from 'fs'
import { statfs } from 'fs/promises'
import { dirname, resolve } from 'path'

export interface DiskSpaceInfo {
  /** Requested storage directory path. */
  path:  string
  /** Free bytes available to the current user on the containing volume. */
  free:  number
  /** Total bytes on the containing volume. */
  total: number
}

export interface StatfsLike {
  bsize:  number | bigint
  blocks: number | bigint
  bavail: number | bigint
}

/**
 * Walks up from `targetPath` to the nearest existing ancestor directory, so a
 * brand-new install whose `models/` directory has not been created yet still
 * measures the volume it will live on.
 */
export function resolveExistingAncestor(
  targetPath: string,
  exists: (candidate: string) => boolean = existsSync,
): string | null {
  const trimmed = targetPath.trim()
  if (!trimmed) return null
  let current = resolve(trimmed)
  while (true) {
    if (exists(current)) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Converts a `statfs` result into bytes; returns null on invalid numbers. */
export function statfsToDiskSpace(path: string, stats: StatfsLike): DiskSpaceInfo | null {
  const bsize  = Number(stats.bsize)
  const blocks = Number(stats.blocks)
  const bavail = Number(stats.bavail)
  if (!Number.isFinite(bsize) || !Number.isFinite(blocks) || !Number.isFinite(bavail)) return null
  if (bsize <= 0 || blocks < 0 || bavail < 0) return null
  const total = blocks * bsize
  const free  = Math.min(bavail * bsize, total)
  return { path, free, total }
}

export interface ReadDiskSpaceOptions {
  exists?: (candidate: string) => boolean
  statfsFn?: (candidate: string) => Promise<StatfsLike>
}

export async function readDiskSpace(
  dirPath: string,
  options: ReadDiskSpaceOptions = {},
): Promise<DiskSpaceInfo | null> {
  const probePath = resolveExistingAncestor(dirPath, options.exists)
  if (!probePath) return null
  const fn = options.statfsFn ?? ((p) => statfs(p))
  try {
    const stats = await fn(probePath)
    return statfsToDiskSpace(dirPath, stats)
  } catch {
    return null
  }
}
