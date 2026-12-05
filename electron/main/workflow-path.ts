import { resolvePathWithinRoot } from './extension-path-guard'

// Characters that would turn an id into a path: separators on either platform,
// a drive letter, a NUL that truncates the name in native code.
const PATH_LIKE = /[\\/:\0]/

/**
 * The file `<id>.json` directly inside the workflows folder.
 *
 * Workflow ids come from the renderer (save, delete) and from the imported
 * file itself (import), so they are untrusted: an id such as `../../x` or
 * `C:\...` must never choose where the file is written or deleted.
 */
export function resolveWorkflowFile(workflowsDir: string, id: unknown): string {
  if (typeof id !== 'string' || id.trim() === '' || id === '.' || id === '..' || PATH_LIKE.test(id)) {
    throw new Error('Invalid workflow id')
  }
  return resolvePathWithinRoot(workflowsDir, `${id}.json`)
}
