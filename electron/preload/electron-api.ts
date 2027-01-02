import type {
  AssetLibraryListResult,
  AssetLibraryOpenRequest,
  AssetLibraryOpenResult,
  AssetLibraryReadRequest,
  AssetLibraryReadResult,
  AssetThumbnailSaveRequest,
  AssetThumbnailSaveResult,
  AssetThumbnailStatusResult,
} from '../../src/shared/types/assetLibrary'
import type { PageTask, PageTaskRequest, PageTaskResult } from '../../src/shared/types/pageTasks'
import type { PageProjectRequest, PageProjectResult } from '../../src/shared/types/pageProjects'
import type {
  Conversation as AgentConversation,
  ConversationSummary as AgentConversationSummary,
} from '../main/agent-conversations'

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  send(channel: string, ...args: unknown[]): void
  on(channel: string, listener: (...args: unknown[]) => void): void
  removeListener(channel: string, listener: (...args: unknown[]) => void): void
  removeAllListeners(channel: string): void
}

export interface WebFrameLike {
  setZoomFactor(factor: number): void
}

export type WebUtilsLike = Pick<typeof import('electron').webUtils, 'getPathForFile'>

export function createElectronApi(ipcRenderer: IpcRendererLike, webFrame: WebFrameLike, webUtils: WebUtilsLike) {
  return {
    // Window controls
    window: {
      minimize:     () => ipcRenderer.send('window:minimize'),
      maximize:     () => ipcRenderer.send('window:maximize'),
      close:        () => ipcRenderer.send('window:close'),
      isMaximized:  () => ipcRenderer.invoke('window:isMaximized') as Promise<boolean>,
      onMaximizeChange: (cb: (isMaximized: boolean) => void) => {
        ipcRenderer.on('window:maximizeChanged', (_event, isMaximized) => cb(isMaximized as boolean))
      },
      offMaximizeChange: () => ipcRenderer.removeAllListeners('window:maximizeChanged'),
      onVisibleChange: (cb: (visible: boolean) => void) => {
        ipcRenderer.on('window:visibleChanged', (_event, visible) => cb(visible as boolean))
      },
      offVisibleChange: () => ipcRenderer.removeAllListeners('window:visibleChanged'),
    },

    // Native OS notifications (Windows toast / macOS Notification Center / Linux)
    notifications: {
      show: (title: string, body: string): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('notifications:show', title, body) as Promise<{ success: boolean; error?: string }>,
    },

    // Renderer UI (zoom whole page — scales every px/rem consistently)
    ui: { setZoomFactor: (factor: number) => webFrame.setZoomFactor(factor) },

    // Shell utilities
    shell: { openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url) },

    // Slicer integration — open a model in OrcaSlicer via its deeplink
    slicer: {
      open: (url: string): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('slicer:open', url) as Promise<{ success: boolean; error?: string }>,
    },

    // System info
    system: {
      memory: (): Promise<{ total: number; used: number; available: number }> =>
        ipcRenderer.invoke('system:memory') as Promise<{ total: number; used: number; available: number }>,
      /** VRAM in bytes of the largest NVIDIA GPU; null without NVIDIA, on macOS, or when a sample timed out. */
      gpuMemory: (): Promise<{ total: number; used: number; available: number; name: string } | null> =>
        ipcRenderer.invoke('system:gpuMemory') as Promise<{ total: number; used: number; available: number; name: string } | null>,
    },

    // Python / FastAPI bridge
    python: {
      start:     (): Promise<{ success: boolean; port?: number; error?: string }> =>
        ipcRenderer.invoke('python:start') as Promise<{ success: boolean; port?: number; error?: string }>,
      status:    (): Promise<{ ready: boolean; apiUrl: string }> =>
        ipcRenderer.invoke('python:status') as Promise<{ ready: boolean; apiUrl: string }>,
      onCrashed: (cb: (data: { code: number | null }) => void) => {
        ipcRenderer.on('python:crashed', (_event, data) => cb(data as { code: number | null }))
      },
      offCrashed: () => ipcRenderer.removeAllListeners('python:crashed'),
      onLog:  (cb: (line: string) => void) => {
        ipcRenderer.on('python:log', (_event, line) => cb(line as string))
      },
      offLog: () => ipcRenderer.removeAllListeners('python:log'),
    },

    // File system dialogs + local file reading
    fs: {
      // A path only comes back for a real file the user dropped or chose, never
      // for one a page builds, so main lets the renderer read it.
      getPathForFile:    (file: Parameters<WebUtilsLike['getPathForFile']>[0]): string => {
        const filePath = webUtils.getPathForFile(file)
        if (filePath) ipcRenderer.send('fs:grantDroppedFile', filePath)
        return filePath
      },
      selectImage:       (): Promise<string | null> =>
        ipcRenderer.invoke('fs:selectImage') as Promise<string | null>,
      selectMeshFile:    (): Promise<string | null> =>
        ipcRenderer.invoke('fs:selectMeshFile') as Promise<string | null>,
      saveModel:         (defaultName: string): Promise<string | null> =>
        ipcRenderer.invoke('fs:saveModel', defaultName) as Promise<string | null>,
      readFileBase64:    (filePath: string, options?: { ask?: boolean }): Promise<string> =>
        ipcRenderer.invoke('fs:readFileBase64', filePath, options) as Promise<string>,
      selectDirectory:   (defaultPath?: string): Promise<string | null> =>
        ipcRenderer.invoke('fs:selectDirectory', defaultPath) as Promise<string | null>,
      savePath:          (args: { filters: { name: string; extensions: string[] }[]; defaultPath?: string }): Promise<string | null> =>
        ipcRenderer.invoke('fs:savePath', args) as Promise<string | null>,
      listFiles:         (dirPath: string, extensions?: string[], options?: { ask?: boolean }): Promise<string[]> =>
        ipcRenderer.invoke('fs:listFiles', dirPath, extensions, options) as Promise<string[]>,
      selectTextFile:    (): Promise<string | null> =>
        ipcRenderer.invoke('fs:selectTextFile') as Promise<string | null>,
      moveDirectory:     (args: { src: string; dest: string }): Promise<{ success: boolean; error?: string; kept?: string[] }> =>
        ipcRenderer.invoke('fs:moveDirectory', args) as Promise<{ success: boolean; error?: string; kept?: string[] }>,
      deleteDirectory:   (dirPath: string): Promise<{ success: boolean; error?: string; kept?: string[] }> =>
        ipcRenderer.invoke('fs:deleteDirectory', dirPath) as Promise<{ success: boolean; error?: string; kept?: string[] }>,
      storageEntries:    (kind: 'models' | 'workspace' | 'workflows'): Promise<{ modly: string[]; other: string[] }> =>
        ipcRenderer.invoke('fs:storageEntries', kind) as Promise<{ modly: string[]; other: string[] }>,
      checkStorageLocation: (dirPath: string): Promise<{ ok: boolean; error?: string }> =>
        ipcRenderer.invoke('fs:checkStorageLocation', dirPath) as Promise<{ ok: boolean; error?: string }>,
      readScreenshotDataUrl: (filename: string): Promise<string> =>
        ipcRenderer.invoke('fs:readScreenshotDataUrl', filename) as Promise<string>,
    },

    // Secure storage — OS-level encryption for secrets (API keys, …)
    secureStore: {
      encrypt: (plainText: string): Promise<string> => ipcRenderer.invoke('secure:encrypt', plainText) as Promise<string>,
      // null = one of our blobs that couldn't be decrypted here (different OS
      // user/machine). Never the ciphertext — see secure-store.ts.
      decrypt: (stored: string): Promise<string | null> => ipcRenderer.invoke('secure:decrypt', stored) as Promise<string | null>,
    },

    // Agent — local LLM models
    agent: {
      // Opens a file picker and copies the chosen .gguf into the agent's models folder.
      addModel: (): Promise<{ success: boolean; cancelled?: boolean; fileName?: string; error?: string }> =>
        ipcRenderer.invoke('agent:addModel') as Promise<{ success: boolean; cancelled?: boolean; fileName?: string; error?: string }>,
      // Persisted chat conversations (<userData>/agent/conversations/{id}.json).
      conversations: {
        list:   (): Promise<AgentConversationSummary[]> =>
          ipcRenderer.invoke('agent:conversations:list') as Promise<AgentConversationSummary[]>,
        read:   (id: string): Promise<AgentConversation | null> =>
          ipcRenderer.invoke('agent:conversations:read', id) as Promise<AgentConversation | null>,
        save:   (conversation: AgentConversation): Promise<void> =>
          ipcRenderer.invoke('agent:conversations:save', conversation) as Promise<void>,
        remove: (id: string): Promise<void> =>
          ipcRenderer.invoke('agent:conversations:remove', id) as Promise<void>,
      },
    },

    // Settings
    settings: {
      get: (): Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }> =>
        ipcRenderer.invoke('settings:get') as Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }>,
      set: (patch: { modelsDir?: string; workspaceDir?: string; workflowsDir?: string; extensionsDir?: string; hfToken?: string; autoUpdateCheck?: boolean }): Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }> =>
        ipcRenderer.invoke('settings:set', patch) as Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }>,
    },

    // Cache
    cache: {
      clear: (): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('cache:clear') as Promise<{ success: boolean; error?: string }>,
    },

    // API helpers (calls FastAPI from the main process)
    api: {
      updatePaths: (patch: { modelsDir?: string; workspaceDir?: string; extensionsDir?: string }): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('api:updatePaths', patch) as Promise<{ success: boolean; error?: string }>,
    },

    // Model management
    model: {
      export:         (args: { outputUrl: string; format: string }) => ipcRenderer.invoke('model:export', args),
      listDownloaded: () => ipcRenderer.invoke('model:listDownloaded'),
      isDownloaded:   (modelId: string) => ipcRenderer.invoke('model:isDownloaded', modelId),
      hasLocalData:    (modelId: string) => ipcRenderer.invoke('model:hasLocalData', modelId),
      sharedGroups:    (extensionId: string) => ipcRenderer.invoke('model:sharedGroups', extensionId),
      download:       (modelId: string, variantId?: string) => (variantId === undefined
        ? ipcRenderer.invoke('model:download', modelId)
        : ipcRenderer.invoke('model:download', modelId, variantId)),
      pauseDownload:  (modelId: string) => ipcRenderer.invoke('model:pauseDownload', modelId),
      cancelDownload: (modelId: string) => ipcRenderer.invoke('model:cancelDownload', modelId),
      delete:         (modelId: string) => ipcRenderer.invoke('model:delete', modelId),
      deleteSharedGroup: (extensionId: string, groupId: string) => ipcRenderer.invoke('model:deleteSharedGroup', extensionId, groupId),
      deleteExtensionWeights: (extensionId: string) => ipcRenderer.invoke('model:deleteExtensionWeights', extensionId),
      installedWeightVariants: (modelId: string) => ipcRenderer.invoke('model:installedWeightVariants', modelId),
      deleteWeightVariant: (modelId: string, variantId: string) => ipcRenderer.invoke('model:deleteWeightVariant', modelId, variantId),
      unloadAll:      () => ipcRenderer.invoke('model:unloadAll'),
      showInFolder:   (modelId: string) => ipcRenderer.invoke('model:showInFolder', modelId),
      activeDownloads: (): Promise<{ modelId: string; percent: number; file?: string; fileIndex?: number; totalFiles?: number }[]> =>
        ipcRenderer.invoke('model:activeDownloads') as Promise<{ modelId: string; percent: number; file?: string; fileIndex?: number; totalFiles?: number }[]>,
      onProgress:     (cb: (data: {
        modelId: string
        percent: number
        file?: string
        fileIndex?: number
        totalFiles?: number
        status?: string
        bytesDownloaded?: number
        totalBytes?: number
        stalledSeconds?: number
        paused?: boolean
        cancelled?: boolean
      }) => void) => {
        ipcRenderer.on('model:downloadProgress', (_event, data) => cb(data as {
          modelId: string
          percent: number
          file?: string
          fileIndex?: number
          totalFiles?: number
          status?: string
          bytesDownloaded?: number
          totalBytes?: number
          stalledSeconds?: number
          paused?: boolean
          cancelled?: boolean
        }))
      },
      offProgress:    () => ipcRenderer.removeAllListeners('model:downloadProgress'),
      // Returns an unsubscribe for this callback only; offWeightsChanged drops every listener.
      onWeightsChanged: (cb: () => void) => {
        const listener = () => cb()
        ipcRenderer.on('model:weightsChanged', listener)
        return () => { ipcRenderer.removeListener('model:weightsChanged', listener) }
      },
      offWeightsChanged: () => ipcRenderer.removeAllListeners('model:weightsChanged'),
    },

    // App metadata
    app: {
      info: (): Promise<{ version: string; userData: string; modelsDir: string; apiUrl: string; platform: string; arch: string }> =>
        ipcRenderer.invoke('app:info') as Promise<{ version: string; userData: string; modelsDir: string; apiUrl: string; platform: string; arch: string }>,
      onError:  (cb: (message: string) => void) => {
        ipcRenderer.on('app:error', (_event, message) => cb(message as string))
      },
      offError: () => ipcRenderer.removeAllListeners('app:error'),
    },

    // Logging
    log: {
      error:   (message: string) => ipcRenderer.send('log:error', message),
      getPath: (): Promise<string> => ipcRenderer.invoke('log:getPath') as Promise<string>,
      readAll: (session?: string): Promise<Record<string, string>> => ipcRenderer.invoke('log:readAll', session) as Promise<Record<string, string>>,
      listSessions: (): Promise<string[]> => ipcRenderer.invoke('log:listSessions') as Promise<string[]>,
    },

    // Workspace filesystem-based persistence
    workspace: {
      listCollections: (): Promise<string[]> =>
        ipcRenderer.invoke('workspace:listCollections') as Promise<string[]>,
      createCollection: (name: string): Promise<void> =>
        ipcRenderer.invoke('workspace:createCollection', name) as Promise<void>,
      renameCollection: (oldName: string, newName: string): Promise<void> =>
        ipcRenderer.invoke('workspace:renameCollection', { oldName, newName }) as Promise<void>,
      deleteCollection: (name: string): Promise<void> =>
        ipcRenderer.invoke('workspace:deleteCollection', name) as Promise<void>,
      listJobs: (collection: string): Promise<unknown[]> =>
        ipcRenderer.invoke('workspace:listJobs', collection) as Promise<unknown[]>,
      saveJobMeta: (collection: string, filename: string, meta: unknown): Promise<void> =>
        ipcRenderer.invoke('workspace:saveJobMeta', { collection, filename, meta }) as Promise<void>,
      deleteJob: (collection: string, filename: string): Promise<void> =>
        ipcRenderer.invoke('workspace:deleteJob', { collection, filename }) as Promise<void>,
      library: {
        list: (): Promise<AssetLibraryListResult> => ipcRenderer.invoke('workspace:library:list') as Promise<AssetLibraryListResult>,
        read: (request: AssetLibraryReadRequest): Promise<AssetLibraryReadResult> => ipcRenderer.invoke('workspace:library:read', request) as Promise<AssetLibraryReadResult>,
        open: (request: AssetLibraryOpenRequest): Promise<AssetLibraryOpenResult> => ipcRenderer.invoke('workspace:library:open', request) as Promise<AssetLibraryOpenResult>,
      },
      thumbnails: {
        status: (workspacePath: string): Promise<AssetThumbnailStatusResult> => ipcRenderer.invoke('workspace:thumbnails:status', { workspacePath }) as Promise<AssetThumbnailStatusResult>,
        save: (request: AssetThumbnailSaveRequest): Promise<AssetThumbnailSaveResult> => ipcRenderer.invoke('workspace:thumbnails:save', request) as Promise<AssetThumbnailSaveResult>,
      },
      // Images handed over as bytes (pasted, dropped from a browser), saved to <workspace>/Images/.
      images: {
        save: (request: { bytes: Uint8Array; name?: string; mime: string }): Promise<{ success: true; path: string } | { success: false; error: string }> =>
          ipcRenderer.invoke('workspace:images:save', request) as Promise<{ success: true; path: string } | { success: false; error: string }>,
        reveal: (path: string): Promise<{ success: boolean; error?: string }> =>
          ipcRenderer.invoke('workspace:images:reveal', path) as Promise<{ success: boolean; error?: string }>,
      },
    },

    // Extensions
    extensions: {
      list: (): Promise<unknown[]> =>
        ipcRenderer.invoke('extensions:list') as Promise<unknown[]>,

      installFromGitHub: (url: string): Promise<{
        success: boolean; error?: string; cancelled?: boolean
        extensionId?: string
        extension?: unknown
      }> => ipcRenderer.invoke('extensions:installFromGitHub', url) as Promise<{
        success: boolean; error?: string; cancelled?: boolean
        extensionId?: string
        extension?: unknown
      }>,

      installFromLocal: (): Promise<{
        success: boolean; error?: string; cancelled?: boolean
        needsRepair?: boolean
        extensionId?: string
        extension?: unknown
        localPath?: string
      }> => ipcRenderer.invoke('extensions:installFromLocal') as Promise<{
        success: boolean; error?: string; cancelled?: boolean
        needsRepair?: boolean
        extensionId?: string
        extension?: unknown
        localPath?: string
      }>,

      uninstall: (extensionId: string): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('extensions:uninstall', extensionId) as Promise<{ success: boolean; error?: string }>,

      repair: (extensionId: string): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('extensions:repair', extensionId) as Promise<{ success: boolean; error?: string }>,

      reload: (): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('extensions:reload') as Promise<{ success: boolean; error?: string }>,

      runProcess: (
        extensionId: string,
        input:       { filePath?: string; text?: string; texts?: (string | undefined)[]; nodeId?: string },
        params:      Record<string, unknown>,
      ): Promise<{ success: boolean; result?: { filePath?: string; text?: string }; error?: string }> =>
        ipcRenderer.invoke('extensions:runProcess', extensionId, input, params) as Promise<{ success: boolean; result?: { filePath?: string; text?: string }; error?: string }>,

      // Library access for extension pages
      listPageAssets: (): Promise<AssetLibraryListResult> =>
        ipcRenderer.invoke('extensions:listPageAssets') as Promise<AssetLibraryListResult>,
      readPageAsset: (workspacePath: string): Promise<{ success: true; bytes: Uint8Array } | { success: false; error: string }> =>
        ipcRenderer.invoke('extensions:readPageAsset', workspacePath) as Promise<{ success: true; bytes: Uint8Array } | { success: false; error: string }>,
      savePageAsset: (request: { extensionId: string; name: string; bytes: Uint8Array; overwrite?: boolean }): Promise<{ success: true; workspacePath: string } | { success: false; error: string }> =>
        ipcRenderer.invoke('extensions:savePageAsset', request) as Promise<{ success: true; workspacePath: string } | { success: false; error: string }>,
      pageProject: (extensionId: string, request: PageProjectRequest): Promise<PageProjectResult> =>
        ipcRenderer.invoke('extensions:pageProject', extensionId, request) as Promise<PageProjectResult>,
      pageTask: (extensionId: string, request: PageTaskRequest): Promise<PageTaskResult> =>
        ipcRenderer.invoke('extensions:pageTask', extensionId, request) as Promise<PageTaskResult>,
      onPageTaskChanged: (cb: (changed: { extensionId: string; task: PageTask }) => void) => {
        ipcRenderer.on('extensions:pageTaskChanged', (_event, changed) => cb(changed as { extensionId: string; task: PageTask }))
      },
      offPageTaskChanged: () => ipcRenderer.removeAllListeners('extensions:pageTaskChanged'),
      onPageStopped: (cb: (stopped: { extensionId: string; reason: 'refused' | 'not-answered' | 'disk-full' }) => void) => {
        ipcRenderer.on('extensions:pageStopped', (_event, stopped) => cb(stopped as Parameters<typeof cb>[0]))
      },
      offPageStopped: () => ipcRenderer.removeAllListeners('extensions:pageStopped'),

      onInstallProgress: (cb: (data: {
        step: 'downloading' | 'extracting' | 'validating' | 'setting_up' | 'done' | 'error'
        percent?: number
        extensionId?: string
        message?: string
      }) => void) => {
        ipcRenderer.on('extensions:installProgress', (_event, data) => cb(data as {
          step: 'downloading' | 'extracting' | 'validating' | 'setting_up' | 'done' | 'error'
          percent?: number
          extensionId?: string
          message?: string
        }))
      },
      offInstallProgress: () => ipcRenderer.removeAllListeners('extensions:installProgress'),
    },

    // Workflows
    workflows: {
      list:   ():                                              Promise<unknown[]>                            => ipcRenderer.invoke('workflows:list') as Promise<unknown[]>,
      save:   (workflow: { id: string; [key: string]: unknown }): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('workflows:save', workflow) as Promise<{ success: boolean; error?: string }>,
      delete: (id: string):                                   Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('workflows:delete', id) as Promise<{ success: boolean; error?: string }>,
      import: ():                                             Promise<{ success: boolean; error?: string; workflow?: unknown }> => ipcRenderer.invoke('workflows:import') as Promise<{ success: boolean; error?: string; workflow?: unknown }>,
      export: (workflow: { id: string; name?: string; [key: string]: unknown }): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('workflows:export', workflow) as Promise<{ success: boolean; error?: string }>,
    },

    // Auto-updater
    updater: {
      check: (): Promise<{ success: boolean }> =>
        ipcRenderer.invoke('updater:check') as Promise<{ success: boolean }>,
      quitAndInstall: (): Promise<void> =>
        ipcRenderer.invoke('updater:quitAndInstall') as Promise<void>,
      onApplying: (cb: (data: { version: string }) => void) => {
        ipcRenderer.on('updater:applying', (_event, data) => cb(data as { version: string }))
      },
      offApplying: () => ipcRenderer.removeAllListeners('updater:applying'),
      onMajorMinorAvailable: (cb: (data: { version: string }) => void) => {
        ipcRenderer.on('updater:major-minor-available', (_event, data) => cb(data as { version: string }))
      },
      offMajorMinorAvailable: () => ipcRenderer.removeAllListeners('updater:major-minor-available'),
    },

    // First-run setup
    setup: {
      check:        (): Promise<{ needed: boolean; defaultDataDir: string; platform: string; arch: string }> =>
        ipcRenderer.invoke('setup:check') as Promise<{ needed: boolean; defaultDataDir: string; platform: string; arch: string }>,
      run:          (): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke('setup:run') as Promise<{ success: boolean; error?: string }>,
      saveDataDir:  (baseDir: string): Promise<void> =>
        ipcRenderer.invoke('setup:saveDataDir', { baseDir }) as Promise<void>,
      onProgress:  (cb: (data: { step: string; percent: number; currentPackage?: string }) => void) => {
        ipcRenderer.on('setup:progress', (_event, data) => cb(data as { step: string; percent: number; currentPackage?: string }))
      },
      offProgress: () => ipcRenderer.removeAllListeners('setup:progress'),
      onComplete:  (cb: () => void) => {
        ipcRenderer.on('setup:complete', () => cb())
      },
      offComplete: () => ipcRenderer.removeAllListeners('setup:complete'),
      onError:     (cb: (data: { message: string }) => void) => {
        ipcRenderer.on('setup:error', (_event, data) => cb(data as { message: string }))
      },
      offError:    () => ipcRenderer.removeAllListeners('setup:error'),
    },
  }
}
