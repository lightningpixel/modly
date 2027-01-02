/** A call an extension page makes on its tasks. Main checks every field: pages are untrusted. */
export type PageTaskRequest =
  | { action: 'available' }
  | { action: 'list' }
  | { action: 'run'; model: unknown; image: unknown; prompt: unknown; params: unknown }
  | { action: 'cancel'; id: unknown }

export type PageTaskResult = { success: true; result: unknown } | { success: false; error: string }

/** A model run, as the page that started it sees it. */
export interface PageTask {
  id: string
  model: string
  status: 'pending' | 'running' | 'done' | 'error' | 'cancelled'
  /** 0 to 100 */
  progress: number
  step: string | null
  /** Library path of the result, once done. */
  path: string | null
  error: string | null
}
