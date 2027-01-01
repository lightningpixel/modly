/** A call an extension page makes on its projects. Main checks every field: pages are untrusted. */
export type PageProjectRequest =
  | { action: 'list' }
  | { action: 'files'; name: unknown }
  | { action: 'read'; name: unknown; path: unknown }
  | { action: 'save'; name: unknown; files: unknown }
  | { action: 'write'; name: unknown; path: unknown; bytes: unknown }
  | { action: 'delete'; name: unknown }

export type PageProjectResult = { success: true; result: unknown } | { success: false; error: string }
