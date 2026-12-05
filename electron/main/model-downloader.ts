/**
 * ModelDownloader — downloads models via the SSE endpoint of the Python backend.
 * No longer depends on the Go API catalog.
 */
import { existsSync, readdirSync, statSync, readFileSync } from 'fs'
import { join } from 'path'
import { resolvePathWithinRoot } from './extension-path-guard'
import { getHfToken } from './hf-token'
import { apiBaseUrl } from './python-bridge'
import type { ModelSource } from './model-sources'

export interface DownloadProgress {
  percent: number
  file?: string
  fileIndex?: number
  totalFiles?: number
  status?: string
  bytesDownloaded?: number
  totalBytes?: number
  stalledSeconds?: number
}
export type ProgressCallback = (progress: DownloadProgress) => void

const pythonApiUrl = (): string => process.env['PYTHON_API_URL'] ?? apiBaseUrl()

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * Check if a model is already downloaded (directory exists and is non-empty).
 */
export function isModelDownloaded(modelsDir: string, modelId: string, downloadCheck?: string): boolean {
  // Confined to modelsDir, or this becomes an existence probe for any path.
  let modelDir: string
  try {
    modelDir = resolvePathWithinRoot(modelsDir, modelId)
  } catch {
    return false
  }
  if (!existsSync(modelDir)) return false
  if (downloadCheck && downloadCheck.trim()) {
    try {
      return existsSync(resolvePathWithinRoot(modelDir, downloadCheck))
    } catch {
      return false
    }
  }
  try {
    return readdirSync(modelDir).length > 0
  } catch {
    return false
  }
}

/**
 * Recursively compute the total size in bytes of a directory.
 */
function dirSizeBytes(dirPath: string): number {
  let total = 0
  try {
    for (const entry of readdirSync(dirPath)) {
      const full = join(dirPath, entry)
      try {
        const s = statSync(full)
        total += s.isDirectory() ? dirSizeBytes(full) : s.size
      } catch { /* skip unreadable entries */ }
    }
  } catch { /* skip unreadable dir */ }
  return total
}

/**
 * Read HuggingFace download metadata files to get declared file sizes.
 * HF stores these at <modelDir>/.cache/huggingface/download/<filename>.metadata
 * Each file is JSON with a "size" field (bytes).
 * Used as fallback when dirSizeBytes returns near-zero (e.g. symlinks on Windows).
 */
function getModelSizeFromHFMetadata(modelDir: string): number {
  const cacheDir = join(modelDir, '.cache', 'huggingface', 'download')
  if (!existsSync(cacheDir)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(cacheDir)) {
      if (!entry.endsWith('.metadata')) continue
      try {
        const data = JSON.parse(readFileSync(join(cacheDir, entry), 'utf-8'))
        if (typeof data.size === 'number' && data.size > 0) total += data.size
      } catch { /* skip malformed metadata */ }
    }
  } catch { /* skip unreadable cache dir */ }
  return total
}

/**
 * List all locally downloaded models by scanning the models directory.
 * Returns id, name and size_gb (rounded to 1 decimal).
 */
export function listDownloadedModels(modelsDir: string): { id: string; name: string; size_gb: number }[] {
  if (!existsSync(modelsDir)) return []
  try {
    return readdirSync(modelsDir)
      .filter((name) => {
        try {
          const dir = join(modelsDir, name)
          return statSync(dir).isDirectory() && readdirSync(dir).length > 0
        } catch {
          return false
        }
      })
      .map((name) => {
        const modelDir = join(modelsDir, name)
        let bytes = dirSizeBytes(modelDir)
        // Fallback: if near-zero (symlinks not followed), use HF metadata declared sizes
        if (bytes < 1_000_000) bytes = getModelSizeFromHFMetadata(modelDir)
        const size_gb = Math.round(bytes / 1e9 * 10) / 10
        return { id: name, name, size_gb }
      })
  } catch {
    return []
  }
}

/**
 * Download a model from HuggingFace Hub via the Python FastAPI SSE endpoint.
 * Reports progress (0–100) via the onProgress callback.
 */
export async function downloadModelFromHF(
  repoId:        string,
  modelId:       string,
  onProgress:    ProgressCallback,
  skipPrefixes?: string[],
  includePrefixes?: string[],
): Promise<void> {
  const { net } = require('electron')
  let url = `${pythonApiUrl()}/model/hf-download?repo_id=${encodeURIComponent(repoId)}&model_id=${encodeURIComponent(modelId)}`
  if (skipPrefixes && skipPrefixes.length > 0) {
    url += `&skip_prefixes=${encodeURIComponent(JSON.stringify(skipPrefixes))}`
  }
  if (includePrefixes && includePrefixes.length > 0) {
    url += `&include_prefixes=${encodeURIComponent(JSON.stringify(includePrefixes))}`
  }
  // Header, never a query param: uvicorn logs the full request line to stdout,
  // python-bridge pipes that into runtime.log, and `log:readAll` hands that file
  // to the user for bug reports. The token used to ride all the way there.
  const hfToken = getHfToken()   // decrypted cache — settings.json holds the ciphertext
  const res = await net.fetch(url, hfToken ? { headers: { 'X-HF-Token': hfToken } } : undefined)
  if (!res.ok) throw new Error(`HuggingFace download failed: HTTP ${res.status}`)
  await consumeDownloadStream(res, onProgress)
}

/** Download a validated node-level source plan through one aggregate SSE stream. */
export async function downloadModelSourcesFromHF(
  modelId: string,
  sources: ModelSource[],
  onProgress: ProgressCallback,
): Promise<void> {
  const { net } = require('electron')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const hfToken = getHfToken()
  if (hfToken) headers.Authorization = `Bearer ${hfToken}`
  const url = `${pythonApiUrl()}/model/hf-download-sources?model_id=${encodeURIComponent(modelId)}`
  const res = await net.fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sources }),
  })
  if (!res.ok) throw new Error(`HuggingFace multi-source download failed: HTTP ${res.status}`)
  await consumeDownloadStream(res, onProgress)
}

async function consumeDownloadStream(
  res: Response,
  onProgress: ProgressCallback,
): Promise<void> {
  if (!res.body) throw new Error('No response body from HF download stream')

  const decoder = new TextDecoder()
  const reader  = res.body.getReader()
  let buffer = ''
  const STALL_TIMEOUT_MS = 120_000

  async function readWithTimeout() {
    // The timer has to be cleared: an SSE stream emitting ~10 events/s otherwise
    // keeps every timer created in the last 120 s alive in the main process.
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Model download stalled for ${Math.round(STALL_TIMEOUT_MS / 1000)}s`)),
            STALL_TIMEOUT_MS,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  while (true) {
    const { done, value } = await readWithTimeout()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      try {
        const data = JSON.parse(line.slice(6))
        if (typeof data.percent === 'number') onProgress({
          percent:    data.percent,
          file:       data.file,
          fileIndex:  data.fileIndex,
          totalFiles: data.totalFiles,
          status:     data.status,
          bytesDownloaded: data.bytesDownloaded,
          totalBytes: data.totalBytes,
          stalledSeconds:  data.stalledSeconds,
        })
        if (data.paused) throw new Error('Model download paused')
        if (data.cancelled) throw new Error('Model download cancelled')
        if (data.error) throw new Error(`HF download error: ${data.error}`)
      } catch (e) {
        if (
          e instanceof Error &&
          (
            e.message.startsWith('HF download error:') ||
            e.message === 'Model download paused' ||
            e.message === 'Model download cancelled'
          )
        ) throw e
      }
    }
  }
}
