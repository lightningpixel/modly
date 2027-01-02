import type { PageTask, PageTaskRequest, PageTaskResult } from '../../src/shared/types/pageTasks'
import { failure } from './extension-pages'

// Lets extension pages run the models their manifest lists in `uses`. This side
// knows which page asks, asks the user, and keeps each page to its own tasks.
// The backend checks the image and the settings, and runs the model (see
// api/routers/page_tasks.py).
//
// Free of Electron imports, so the node tests can load it.

/** Finished tasks a page still finds in its list. */
const KEPT_TASKS = 20
/** Status checks missed in a row before a task is given up. */
const MAX_MISSES = 60

export const MAX_PAGE_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_PAGE_PROMPT_CHARS = 2000
/** Calls a page may have on their way to the backend: each can hold a large image. */
const MAX_STARTING = 5

export interface BackendJob {
  status: PageTask['status']
  progress: number
  step?: string | null
  output_url?: string | null
  error?: string | null
}

/** What the model works from: one or the other, depending on the model. */
export type PageTaskInput = { image: Uint8Array } | { prompt: string }

export interface PageTaskHost {
  /** The model extensions the page's manifest lists now; throws once it is uninstalled. */
  uses: (extensionId: string) => Promise<string[]>
  /** The extensions the user let this page use. */
  getAllowed: (extensionId: string) => string[] | undefined
  setAllowed: (extensionId: string, uses: string[] | undefined) => void
  /** Asks the user whether the page may run these models. */
  ask: (extensionId: string, uses: string[]) => Promise<boolean>
  /** Throws when the page may not write more on the disk. */
  allowDisk: (extensionId: string) => Promise<void>
  models: (uses: string[]) => Promise<unknown>
  start: (extensionId: string, model: string, input: PageTaskInput, params: object) => Promise<string>
  /** Null when the backend does not know the job. */
  status: (jobId: string) => Promise<BackendJob | null>
  cancel: (jobId: string) => Promise<void>
  /** Tells the page about its task. */
  changed: (extensionId: string, task: PageTask) => void
  /** Logs the details a page must not see. */
  warn: (message: string) => void
}

interface OwnedTask { extensionId: string; task: PageTask; misses: number }

const isOver = ({ status }: PageTask): boolean => status !== 'pending' && status !== 'running'

function taskInput(image: unknown, prompt: unknown): PageTaskInput {
  if (typeof prompt === 'string' && image === undefined) {
    if (prompt.length > MAX_PAGE_PROMPT_CHARS) throw new Error(`The prompt is longer than ${MAX_PAGE_PROMPT_CHARS} characters`)
    return { prompt }
  }
  if (!(image instanceof Uint8Array) || image.byteLength === 0 || prompt !== undefined) {
    throw new Error('tasks.run needs an image or a prompt')
  }
  if (image.byteLength > MAX_PAGE_IMAGE_BYTES) throw new Error('The image is larger than 20 MB')
  return { image }
}

export class PageTasks {
  private tasks = new Map<string, OwnedTask>()
  private asking = new Map<string, Promise<boolean>>()
  /** Pages the user said no to, until Modly restarts. */
  private refused = new Set<string>()
  private starting = new Map<string, number>()
  private readonly host: PageTaskHost

  constructor(host: PageTaskHost) {
    this.host = host
  }

  async handle(extensionId: string, request: PageTaskRequest): Promise<PageTaskResult> {
    try {
      return { success: true, result: await this.answer(extensionId, request) }
    } catch (error) {
      return failure(error)
    }
  }

  private async answer(extensionId: string, request: PageTaskRequest): Promise<unknown> {
    switch (request.action) {
      case 'available': {
        const uses = await this.host.uses(extensionId)
        return uses.length > 0 ? this.host.models(uses) : []
      }
      case 'list':   return this.owned(extensionId).map(({ task }) => task)
      case 'run':    return this.run(extensionId, request)
      case 'cancel': {
        const owned = typeof request.id === 'string' ? this.tasks.get(request.id) : undefined
        if (owned?.extensionId !== extensionId) throw new Error('This page has no such task')
        if (!isOver(owned.task)) await this.host.cancel(owned.task.id)
        return null
      }
      default: throw new Error('Unknown task call')
    }
  }

  private async run(extensionId: string, { model, image, prompt, params }: { model: unknown; image: unknown; prompt: unknown; params: unknown }): Promise<PageTask> {
    if (typeof model !== 'string') throw new Error('tasks.run needs a model')
    const input = taskInput(image, prompt)
    if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new Error('params must be an object')
    const starting = this.starting.get(extensionId) ?? 0
    if (starting >= MAX_STARTING) throw new Error('This page is already starting several tasks: wait for them first')
    this.starting.set(extensionId, starting + 1)
    try {
      return await this.start(extensionId, model, input, params)
    } finally {
      this.starting.set(extensionId, this.starting.get(extensionId)! - 1)
    }
  }

  private async start(extensionId: string, model: string, input: PageTaskInput, params: object): Promise<PageTask> {
    await this.allow(extensionId, model)
    await this.host.allowDisk(extensionId)
    const id = await this.host.start(extensionId, model, input, params)
    try {
      await this.host.uses(extensionId)
    } catch (error) {
      // Uninstalled meanwhile.
      await this.host.cancel(id)
      throw error
    }
    const task: PageTask = { id, model, status: 'pending', progress: 0, step: null, path: null, error: null }
    this.tasks.set(id, { extensionId, task, misses: 0 })
    return task
  }

  /** Throws unless the page declares this model and the user agreed. */
  private async allow(extensionId: string, model: string): Promise<void> {
    for (;;) {
      const uses = await this.host.uses(extensionId)
      if (!uses.includes(model.split('/')[0])) throw new Error(`The page's manifest does not list "${model.slice(0, 60)}" in "uses"`)
      const allowed = this.host.getAllowed(extensionId) ?? []
      if (uses.every((id) => allowed.includes(id))) return
      // Read again after a yes: an update may have changed the list meanwhile.
      if (this.refused.has(extensionId) || !await this.ask(extensionId, uses)) {
        throw new Error('The user did not allow this page to run models')
      }
    }
  }

  /** One question at a time per page, whatever it asks for. */
  private ask(extensionId: string, uses: string[]): Promise<boolean> {
    const pending = this.asking.get(extensionId)
    if (pending) return pending
    const answer = this.host.ask(extensionId, uses).catch(() => false).then((allowed) => {
      this.asking.delete(extensionId)
      if (allowed) this.host.setAllowed(extensionId, uses)
      else this.refused.add(extensionId)
      return allowed
    })
    this.asking.set(extensionId, answer)
    return answer
  }

  /** Reads the state of the running tasks, and tells the pages what changed. */
  async check(): Promise<void> {
    await Promise.all([...this.tasks.values()].filter(({ task }) => !isOver(task)).map(async (owned) => {
      const before = owned.task
      const job = await this.host.status(before.id).catch(() => undefined)
      if (job === undefined && ++owned.misses < MAX_MISSES) return
      if (job) owned.misses = 0
      const after = job ? this.seen(before, job) : { ...before, status: 'error' as const, error: 'Modly lost track of this task' }
      if (JSON.stringify(after) === JSON.stringify(before)) return
      owned.task = after
      if (isOver(after)) this.forgetOldest(owned.extensionId)
      this.host.changed(owned.extensionId, after)
    }))
  }

  private seen(task: PageTask, job: BackendJob): PageTask {
    const failed = job.status === 'error'
    // The backend's error is a Python traceback, full of disk paths. The user finds it in the Queue.
    if (failed) this.host.warn(`${task.model} failed: ${job.error ?? 'no details'}`)
    return {
      ...task,
      status:   job.status,
      progress: job.progress,
      // Written by the model: cut at the first disk path.
      step:     job.step?.replace(/(?:[a-z]:)?[\\/][^\\/]*[\\/].*$/is, '…').slice(0, 200) ?? null,
      path:     job.status === 'done' ? job.output_url?.replace(/^\/workspace\//, '') ?? null : null,
      error:    failed ? 'The model failed: see the Queue for details' : null,
    }
  }

  /** An uninstalled extension loses its tasks and what the user granted it. */
  async forget(extensionId: string): Promise<void> {
    this.refused.delete(extensionId)
    if (this.host.getAllowed(extensionId)) this.host.setAllowed(extensionId, undefined)
    const owned = this.owned(extensionId)
    for (const { task } of owned) this.tasks.delete(task.id)
    await Promise.all(owned.filter(({ task }) => !isOver(task)).map(({ task }) => this.host.cancel(task.id).catch(() => {})))
  }

  private owned(extensionId: string): OwnedTask[] {
    return [...this.tasks.values()].filter((owned) => owned.extensionId === extensionId)
  }

  private forgetOldest(extensionId: string): void {
    const over = this.owned(extensionId).filter(({ task }) => isOver(task))
    for (const { task } of over.slice(0, -KEPT_TASKS)) this.tasks.delete(task.id)
  }
}
