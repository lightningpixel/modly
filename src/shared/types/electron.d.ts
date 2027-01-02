// Type declarations for the Electron API exposed via preload
export {}

import type {
  AssetLibraryListResult,
  AssetLibraryOpenRequest,
  AssetLibraryOpenResult,
  AssetLibraryReadRequest,
  AssetLibraryReadResult,
  AssetThumbnailSaveRequest,
  AssetThumbnailSaveResult,
  AssetThumbnailStatusResult,
} from './assetLibrary'
import type { PageTask, PageTaskRequest, PageTaskResult } from './pageTasks'
import type { PageProjectRequest, PageProjectResult } from './pageProjects'
import type { Conversation, ConversationSummary } from '../utils/agentConversations'

// ─── Extension types ──────────────────────────────────────────────────────────

export interface ExtensionNode {
  id:               string
  name:             string
  input:            'image' | 'text' | 'mesh' | 'audio' | 'scene'
  inputs?:          ('image' | 'text' | 'mesh' | 'audio' | 'scene')[]   // multi-input nodes; overrides input when set
  inputLabels?:     string[]   // display labels per input slot (e.g. positive/negative)
  inputsRequired?:  boolean[]  // per input slot; absent means every slot is required
  output:           'image' | 'text' | 'mesh' | 'audio' | 'scene'
  paramsSchema:     ParamSchema[]
  paramDefaults?:   Record<string, number | string>
  hfRepo?:          string
  downloadCheck?:   string
  hfSkipPrefixes?:  string[]
  hfIncludePrefixes?: string[]
  hasModelSources?: boolean
  weightGroups?:    string[]
  weightVariants?:  WeightVariantsInfo
}

export interface WeightVariantsInfo {
  param:   string   // params_schema id whose value selects the variant
  default: string
  options: { id: string; label: string; sizeGb?: number; vramGb?: number }[]
}

export interface SharedWeightGroup {
  id: string
  dependentNodeIds: string[]
}

export interface ModelExtension {
  type:         'model'
  id:           string
  name:         string
  version?:     string
  description?: string
  author?:      string
  trusted:      boolean
  builtin:      boolean
  source?:      string
  localPath?:   string
  nodes:        ExtensionNode[]
  weightGroups?: SharedWeightGroup[]
  /** Folder exists but is not a loadable extension — see manifestError */
  corrupted?:   boolean
  /** Why the folder is corrupted: manifest gone, manifest unparseable, or install never completed */
  manifestError?: 'missing' | 'invalid' | 'incomplete'
}

export type PickerIntent = 'folder' | 'image' | 'mesh' | 'text'

export interface ParamSchema {
  id:       string
  label:    string
  type:     'select' | 'int' | 'float' | 'string' | 'file-select'
  default:  number | string
  /** select: `hint` is shown under the field while that option is selected. */
  options?: { value: number | string; label: string; hint?: string }[]
  min?:     number
  max?:     number
  step?:    number
  tooltip?: string
  show_if?: Record<string, string | number | (string | number)[]>
  // string: which native dialog the browse button opens (default: 'folder')
  pickerIntent?:  PickerIntent
  /** snake_case alias of pickerIntent, for manifests that follow show_if/dir_from. */
  picker_intent?: PickerIntent
  // file-select: dropdown of the files inside the folder held by another param
  dir_from?:   string     // id of the (string) param holding the folder path
  extensions?: string[]   // file extensions to list (e.g. ["json"])
}

export interface ProcessExtension {
  type:         'process'
  id:           string
  name:         string
  version?:     string
  description?: string
  author?:      string
  trusted:      boolean
  builtin:      boolean
  source?:      string
  localPath?:   string
  entry:        string
  nodes:        ExtensionNode[]
  /** Folder exists but is not a loadable extension — see manifestError */
  corrupted?:   boolean
  /** Why the folder is corrupted: manifest gone, manifest unparseable, or install never completed */
  manifestError?: 'missing' | 'invalid' | 'incomplete'
}

/** Adds a page to the sidebar, shown in an isolated iframe. */
export interface PageExtension {
  type:         'page'
  id:           string
  name:         string
  version?:     string
  description?: string
  author?:      string
  trusted:      boolean
  builtin:      boolean
  source?:      string
  localPath?:   string
  entry:        string
  /** Path data of a 24x24 stroked SVG icon */
  icon?:        string
  /** File extensions the page can be opened on, without the dot */
  opens?:       string[]
  /** False: the page is unloaded when the user leaves it. Loaded until Modly closes otherwise */
  keepAlive?:   boolean
  /** Always empty: a page has no workflow nodes */
  nodes:        ExtensionNode[]
  /** Folder exists but is not a loadable extension — see manifestError */
  corrupted?:   boolean
  /** Why the folder is corrupted: manifest gone, manifest unparseable, or install never completed */
  manifestError?: 'missing' | 'invalid' | 'incomplete'
}

export type AnyExtension = ModelExtension | ProcessExtension | PageExtension

// ─── Process runner types ─────────────────────────────────────────────────────

export interface ProcessInput {
  filePath?: string
  text?:     string
  /** Per-slot texts for multi-text-input nodes (index = target handle slot). */
  texts?:    (string | undefined)[]
  nodeId?:   string
}

export interface ProcessResult {
  filePath?: string
  text?:     string
}

export interface WFNodeData {
  extensionId?:    string
  inputType?:      'image' | 'text'
  enabled:         boolean
  showInGenerate?: boolean
  iterations?:     number   // While container: auto-loop N times (omit/0 = manual only)
  params:          Record<string, unknown>
  // React Flow requires node data to satisfy Record<string, unknown>.
  [key: string]:   unknown
}

export interface WFNode {
  id:        string
  type:      string
  position:  { x: number; y: number }
  data:      WFNodeData
  // Sub-flow / group support (While container)
  parentId?: string
  extent?:   'parent'
  width?:    number
  height?:   number
  style?:    Record<string, unknown>
}

export interface WFEdge {
  id:            string
  source:        string
  target:        string
  sourceHandle?: string | null
  targetHandle?: string | null
}

export interface Workflow {
  id:          string
  name:        string
  description: string
  /** Display folder in the workflow browser (no folder = root) */
  folder?:     string
  /** Pinned in the workflow browser's Bookmarks section */
  bookmarked?: boolean
  nodes:       WFNode[]
  edges:       WFEdge[]
  createdAt:   string
  updatedAt:   string
}

declare global {
  interface Window {
    electron: {
      shell: {
        openExternal: (url: string) => Promise<void>
      }
      slicer: {
        open: (url: string) => Promise<{ success: boolean; error?: string }>
      }
      system: {
        memory: () => Promise<{ total: number; used: number; available: number }>
        /** VRAM in bytes of the largest NVIDIA GPU; null without NVIDIA, on macOS, or when a sample timed out. */
        gpuMemory: () => Promise<{ total: number; used: number; available: number; name: string } | null>
      }
      window: {
        minimize:          () => void
        maximize:          () => void
        close:             () => void
        isMaximized:       () => Promise<boolean>
        onMaximizeChange:  (cb: (isMaximized: boolean) => void) => void
        offMaximizeChange: () => void
        /** False when the window is minimized or hidden */
        onVisibleChange:   (cb: (visible: boolean) => void) => void
        offVisibleChange:  () => void
      }
      notifications: {
        show: (title: string, body: string) => Promise<{ success: boolean; error?: string }>
      }
      ui: {
        setZoomFactor: (factor: number) => void
      }
      python: {
        start:     () => Promise<{ success: boolean; port?: number; error?: string }>
        status:    () => Promise<{ ready: boolean; apiUrl: string }>
        onCrashed: (cb: (data: { code: number | null }) => void) => void
        offCrashed: () => void
        onLog:  (cb: (line: string) => void) => void
        offLog: () => void
      }
      fs: {
        getPathForFile:  (file: File) => string
        selectImage:     () => Promise<string | null>
        selectMeshFile:  () => Promise<string | null>
        saveModel:       (defaultName: string) => Promise<string | null>
        /**
         * Reads a file the user picked, dropped or allowed, or one in the
         * workspace. Otherwise Modly asks the user first, unless `ask` is false
         * (previews the user didn't request): then it just fails.
         */
        readFileBase64:  (filePath: string, options?: { ask?: boolean }) => Promise<string>
        selectDirectory: (defaultPath?: string) => Promise<string | null>
        savePath:        (args: { filters: { name: string; extensions: string[] }[]; defaultPath?: string }) => Promise<string | null>
        /** Same rules as readFileBase64, for folders. */
        listFiles:       (dirPath: string, extensions?: string[], options?: { ask?: boolean }) => Promise<string[]>
        selectTextFile:  () => Promise<string | null>
        moveDirectory:   (args: { src: string; dest: string }) => Promise<{ success: boolean; error?: string; kept?: string[] }>
        deleteDirectory: (dirPath: string) => Promise<{ success: boolean; error?: string; kept?: string[] }>
        /** Entries of a storage folder Modly may move/delete, and the ones it leaves alone. */
        storageEntries:  (kind: 'models' | 'workspace' | 'workflows') => Promise<{ modly: string[]; other: string[] }>
        /** Refuses a drive root, system folder or an ancestor of home/app data as storage. */
        checkStorageLocation: (dirPath: string) => Promise<{ ok: boolean; error?: string }>
        readScreenshotDataUrl: (filename: string) => Promise<string>
      }
      settings: {
        get: () => Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }>
        set: (patch: { modelsDir?: string; workspaceDir?: string; workflowsDir?: string; extensionsDir?: string; hfToken?: string; autoUpdateCheck?: boolean }) => Promise<{ modelsDir: string; workspaceDir: string; workflowsDir: string; extensionsDir: string; hfToken?: string; autoUpdateCheck?: boolean }>
      }
      /** decrypt returns null when the stored blob can't be decrypted here. */
      secureStore: {
        encrypt: (plainText: string) => Promise<string>
        decrypt: (stored: string) => Promise<string | null>
      }
      agent: {
        /** Opens a file picker and copies the chosen .gguf into the agent's models folder. */
        addModel: () => Promise<{ success: boolean; cancelled?: boolean; fileName?: string; error?: string }>
        /** Persisted chat conversations, one JSON file each in <userData>/agent/conversations. */
        conversations: {
          /** Newest first. */
          list:   () => Promise<ConversationSummary[]>
          /** null when the id is invalid, missing or the file is corrupted. */
          read:   (id: string) => Promise<Conversation | null>
          /** Rejects on an invalid id or shape. */
          save:   (conversation: Conversation) => Promise<void>
          remove: (id: string) => Promise<void>
        }
      }
      cache: {
        clear: () => Promise<{ success: boolean; error?: string }>
      }
      api: {
        updatePaths: (patch: { modelsDir?: string; workspaceDir?: string; extensionsDir?: string }) => Promise<{ success: boolean; error?: string }>
      }
      model: {
        export:         (args: { outputUrl: string; format: string }) => Promise<{ success: boolean; error?: string }>
        listDownloaded: () => Promise<{ id: string; name: string; size_gb: number }[]>
        activeDownloads: () => Promise<{ modelId: string; variantId?: string; percent: number; file?: string; fileIndex?: number; totalFiles?: number }[]>
        isDownloaded:   (modelId: string) => Promise<boolean>
        hasLocalData:    (modelId: string) => Promise<boolean>
        sharedGroups:    (extensionId: string) => Promise<SharedWeightGroupState[]>
        download:       (modelId: string, variantId?: string) => Promise<{ success: boolean; error?: string; paused?: boolean; cancelled?: boolean }>
        pauseDownload:  (modelId: string) => Promise<{ success: boolean; error?: string }>
        cancelDownload: (modelId: string) => Promise<{ success: boolean; error?: string }>
        delete:         (modelId: string) => Promise<{ success: boolean; error?: string }>
        deleteSharedGroup: (extensionId: string, groupId: string) => Promise<{ success: boolean; error?: string }>
        deleteExtensionWeights: (extensionId: string) => Promise<{ success: boolean; error?: string }>
        /** Installed variant ids, or null when the node's install state could not be read */
        installedWeightVariants: (modelId: string) => Promise<string[] | null>
        deleteWeightVariant: (modelId: string, variantId: string) => Promise<{ success: boolean; error?: string }>
        unloadAll:      () => Promise<{ success: boolean; error?: string }>
        showInFolder:   (modelId: string) => Promise<void>
        onProgress:     (cb: (data: {
          modelId: string
          variantId?: string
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
        }) => void) => void
        offProgress:    () => void
        /** Returns an unsubscribe that removes only this callback. */
        onWeightsChanged: (cb: () => void) => () => void
        offWeightsChanged: () => void
      }
      app: {
        info: () => Promise<{
          version:   string
          userData:  string
          modelsDir: string
          apiUrl:    string
          platform:  string
          arch:      string
        }>
        onError:  (cb: (message: string) => void) => void
        offError: () => void
      }
      log: {
        error:   (message: string) => void
        getPath: () => Promise<string>
        readAll: (session?: string) => Promise<Record<string, string>>
        listSessions: () => Promise<string[]>
      }
      workspace: {
        listCollections: () => Promise<string[]>
        createCollection: (name: string) => Promise<void>
        renameCollection: (oldName: string, newName: string) => Promise<void>
        deleteCollection: (name: string) => Promise<void>
        listJobs: (collection: string) => Promise<unknown[]>
        saveJobMeta: (collection: string, filename: string, meta: unknown) => Promise<void>
        deleteJob: (collection: string, filename: string) => Promise<void>
        library: {
          list: () => Promise<AssetLibraryListResult>
          read: (request: AssetLibraryReadRequest) => Promise<AssetLibraryReadResult>
          open: (request: AssetLibraryOpenRequest) => Promise<AssetLibraryOpenResult>
        }
        thumbnails: {
          status: (workspacePath: string) => Promise<AssetThumbnailStatusResult>
          save: (request: AssetThumbnailSaveRequest) => Promise<AssetThumbnailSaveResult>
        }
        /** Saves image bytes (PNG/JPEG/WebP, max 40 MB) to <workspace>/Images/ and returns the new file's absolute path. */
        images: {
          save: (request: { bytes: Uint8Array; name?: string; mime: string }) => Promise<{ success: true; path: string } | { success: false; error: string }>
          reveal: (path: string) => Promise<{ success: boolean; error?: string }>
        }
      }
      setup: {
        check:        () => Promise<{ needed: boolean; defaultDataDir: string; platform: string; arch: string }>
        run:          () => Promise<{ success: boolean; error?: string }>
        saveDataDir:  (baseDir: string) => Promise<void>
        onProgress:   (cb: (data: { step: string; percent: number; currentPackage?: string }) => void) => void
        offProgress:  () => void
        onComplete:   (cb: () => void) => void
        offComplete:  () => void
        onError:      (cb: (data: { message: string }) => void) => void
        offError:     () => void
      }
      workflows: {
        list:   () => Promise<Workflow[]>
        save:   (workflow: Workflow) => Promise<{ success: boolean; error?: string }>
        delete: (id: string)        => Promise<{ success: boolean; error?: string }>
        import: ()                  => Promise<{ success: boolean; error?: string; workflow?: Workflow }>
        export: (workflow: Workflow) => Promise<{ success: boolean; error?: string }>
      }
      updater: {
        check:                 () => Promise<{ success: boolean }>
        quitAndInstall:        () => Promise<void>
        onApplying:            (cb: (data: { version: string }) => void) => void
        offApplying:           () => void
        onMajorMinorAvailable: (cb: (data: { version: string }) => void) => void
        offMajorMinorAvailable: () => void
      }
      extensions: {
        list:              () => Promise<AnyExtension[]>
        installFromGitHub: (url: string) => Promise<{
          success:      boolean
          error?:       string
          cancelled?:   boolean
          extensionId?: string
          extension?:   AnyExtension
        }>
        installFromLocal:  () => Promise<{
          success:      boolean
          error?:       string
          cancelled?:   boolean
          needsRepair?: boolean
          extensionId?: string
          extension?:   AnyExtension
          localPath?:   string
        }>
        uninstall:   (extensionId: string) => Promise<{ success: boolean; error?: string }>
        repair:      (extensionId: string) => Promise<{ success: boolean; error?: string }>
        reload:      () => Promise<{ success: boolean; error?: string; errors?: Record<string, string> }>
        runProcess:  (extensionId: string, input: ProcessInput, params: Record<string, unknown>) => Promise<{ success: boolean; result?: ProcessResult; error?: string }>
        listPageAssets: () => Promise<AssetLibraryListResult>
        readPageAsset: (workspacePath: string) => Promise<{ success: true; bytes: Uint8Array } | { success: false; error: string }>
        savePageAsset: (request: { extensionId: string; name: string; bytes: Uint8Array; overwrite?: boolean }) => Promise<{ success: true; workspacePath: string } | { success: false; error: string }>
        pageProject: (extensionId: string, request: PageProjectRequest) => Promise<PageProjectResult>
        pageTask: (extensionId: string, request: PageTaskRequest) => Promise<PageTaskResult>
        /** A model run started by a page moved on. */
        onPageTaskChanged: (cb: (changed: { extensionId: string; task: PageTask }) => void) => void
        offPageTaskChanged: () => void
        /** Main wants a page closed: it uses too much disk space. */
        onPageStopped: (cb: (stopped: { extensionId: string; reason: 'refused' | 'not-answered' | 'disk-full' }) => void) => void
        offPageStopped: () => void
        onInstallProgress: (cb: (data: {
          step:          'downloading' | 'extracting' | 'validating' | 'setting_up' | 'done' | 'error'
          percent?:      number
          extensionId?:  string
          message?:      string
        }) => void) => void
        offInstallProgress: () => void
      }
    }
  }
}

export interface SharedWeightGroupState {
  id: string
  targetId: string
  dependentModelIds: string[]
  downloaded: boolean
  hasLocalData: boolean
}
