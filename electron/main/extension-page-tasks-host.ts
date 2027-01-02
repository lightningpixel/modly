import axios from 'axios'
import { app, dialog, type BrowserWindow } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { getBuiltinExtensionsDir } from './builtin-sync'
import { resolveExtensionPathWithinRoot } from './extension-path-guard'
import { validatePageManifest, type PageManifest } from './extension-pages'
import type { PageDiskGuard } from './extension-page-disk'
import { PageTasks, type BackendJob } from './extension-page-tasks'
import { logger } from './logger'
import { apiBaseUrl } from './python-bridge'
import { getSettings, setSettings } from './settings-store'

const CHECK_EVERY_MS = 1000
/** Room asked for a result whose size is not known yet; the files are counted again once it is there. */
const EXPECTED_RESULT_BYTES = 50 * 1024 * 1024

interface NamedManifest extends PageManifest { name?: unknown; displayName?: unknown }

/** Runs the models extension pages ask for. */
export function startPageTasks(getWindow: () => BrowserWindow | null, pageDisk: PageDiskGuard): PageTasks {
  const userData = app.getPath('userData')

  async function readManifest(id: string): Promise<NamedManifest> {
    const inside = (root: string): Promise<string> => readFile(join(resolveExtensionPathWithinRoot(root, id), 'manifest.json'), 'utf-8')
    return JSON.parse(await inside(getSettings(userData).extensionsDir).catch(() => inside(getBuiltinExtensionsDir()))) as NamedManifest
  }

  async function nameOf(id: string): Promise<string> {
    const manifest = await readManifest(id).catch((): NamedManifest => ({}))
    const name = manifest.displayName ?? manifest.name
    return typeof name === 'string' ? name.replace(/[\s\p{C}]+/gu, ' ').slice(0, 60) : id
  }

  /** The backend's own refusals are written for the page; anything else is not. */
  function refusal(error: unknown): Error {
    const detail: unknown = axios.isAxiosError(error) ? error.response?.data?.detail : undefined
    if (typeof detail === 'string') return new Error(detail)
    logger.warn(`[Extension page] Could not start a task: ${String(error)}`)
    return new Error('Modly could not start this task')
  }

  const tasks = new PageTasks({
    uses: async (id) => {
      const manifest = await readManifest(id)
      if (manifest.type !== 'page') throw new Error('Only an extension page can run tasks')
      validatePageManifest(manifest)
      return (manifest.uses ?? []) as string[]
    },
    getAllowed: (id) => getSettings(userData).pageTaskModels?.[id],
    setAllowed: (id, uses) => {
      const { [id]: _previous, ...others } = getSettings(userData).pageTaskModels ?? {}
      setSettings(userData, { pageTaskModels: uses ? { ...others, [id]: uses } : others })
    },
    ask: async (id, uses) => {
      const window = getWindow()
      if (!window) return false
      const names = await Promise.all(uses.map(async (used) => `• ${await nameOf(used)}`))
      const { response } = await dialog.showMessageBox(window, {
        type:      'question',
        message:   `Let "${await nameOf(id)}" run AI models on this computer?`,
        detail:    `${names.join('\n')}\n\nIt can then start them at any time. They use your graphics card, and their results go to the Library. You can cancel a run from the Queue.`,
        buttons:   ['Don\'t allow', 'Allow'],
        defaultId: 0,
        cancelId:  0,
        noLink:    true,
      })
      return response === 1
    },
    allowDisk: (id) => pageDisk.allowSave(id, EXPECTED_RESULT_BYTES),
    models: async (uses) => {
      try {
        return (await axios.get(`${apiBaseUrl()}/page-tasks/models`, { params: { extensions: uses.join(',') }, timeout: 30_000 })).data
      } catch (error) {
        throw refusal(error)
      }
    },
    start: async (id, model, input, params) => {
      const form = new FormData()
      if ('image' in input) form.append('image', new Blob([new Uint8Array(input.image)]), 'image')
      else form.append('prompt', input.prompt)
      form.append('model_id', model)
      form.append('requested_by', id)
      form.append('params', JSON.stringify(params))
      try {
        return (await axios.post<{ job_id: string }>(`${apiBaseUrl()}/page-tasks`, form, { timeout: 60_000 })).data.job_id
      } catch (error) {
        throw refusal(error)
      }
    },
    status: async (jobId) => {
      const { status, data } = await axios.get<BackendJob>(`${apiBaseUrl()}/generate/status/${jobId}`, {
        timeout: 10_000,
        validateStatus: (code) => code === 200 || code === 404,
      })
      return status === 200 ? data : null
    },
    cancel: async (jobId) => {
      try {
        await axios.post(`${apiBaseUrl()}/generate/cancel/${jobId}`, {}, { timeout: 10_000 })
      } catch (error) {
        logger.warn(`[Extension page] Could not cancel a task: ${String(error)}`)
        throw new Error('Modly could not cancel this task')
      }
    },
    changed: (id, task) => {
      if (task.status === 'done') pageDisk.recount(id)
      const window = getWindow()
      if (window && !window.isDestroyed()) window.webContents.send('extensions:pageTaskChanged', { extensionId: id, task })
    },
    warn: (message) => logger.warn(`[Extension page] ${message}`),
  })

  async function check(): Promise<void> {
    await tasks.check().catch((error) => logger.warn(`[Extension page] Could not follow the tasks: ${String(error)}`))
    setTimeout(check, CHECK_EVERY_MS)
  }
  void check()
  return tasks
}
