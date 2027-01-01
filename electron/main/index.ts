import { app, BrowserWindow, dialog, protocol, shell, session } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { setupIpcHandlers } from './ipc-handlers'
import { PythonBridge } from './python-bridge'
import { logger, archiveCurrentSession } from './logger'
import { initAutoUpdater } from './updater'
import { getBuiltinExtensionsDir, syncBuiltinExtensions } from './builtin-sync'
import { reconcileInterruptedExtensionInstalls } from './extension-install-recovery'
import { getSettings } from './settings-store'
import { APP_HEADER, getAppSecret, isApiRequest, isAppNavigation } from './api-guard'
import { handleThumbnailProtocol, THUMBNAIL_CUSTOM_SCHEME } from './asset-thumbnail-protocol'
import { hasUnsavedExtensionPage } from './extension-page-unsaved'
import { EXTENSION_PAGE_CUSTOM_SCHEME, handleExtensionPageProtocol, restrictPageNetwork, restrictPagePermissions } from './extension-pages-protocol'

let mainWindow: BrowserWindow | null = null
let pythonBridge: PythonBridge | null = null

// When the launching terminal closes, stdout/stderr become broken pipes and
// every console.* write emits an unhandled 'error' (EPIPE) that would loop
// through the uncaughtException handler forever. Swallow stream errors.
process.stdout?.on('error', () => {})
process.stderr?.on('error', () => {})

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    frame: false,
    backgroundColor: '#111113',
    titleBarStyle: 'hidden',
    icon: join(__dirname, '../../resources/icons/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })

  void restrictPageNetwork(mainWindow.webContents)

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // Requests and errors still arrive while the app quits: using a destroyed
  // window throws, which crashed the app as it closed.
  mainWindow.on('closed', () => { mainWindow = null })

  // Keep the renderer's maximize/restore icon in sync — covers the toolbar
  // button, double-clicking the title bar, and OS window-snap gestures.
  mainWindow.on('maximize',   () => mainWindow?.webContents.send('window:maximizeChanged', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximizeChanged', false))

  // Extension pages pause while the window is out of sight. Without background
  // throttling, document.visibilityState never says so. Restoring a maximized
  // window may only report `maximize`, hence the state is read on each event.
  const sendVisible = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('window:visibleChanged', mainWindow.isVisible() && !mainWindow.isMinimized())
  }
  mainWindow.on('minimize', sendVisible)
  mainWindow.on('restore', sendVisible)
  mainWindow.on('maximize', sendVisible)
  mainWindow.on('show', sendVisible)
  mainWindow.on('hide', sendVisible)

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const isMacQuitShortcut =
      process.platform === 'darwin' &&
      input.type === 'keyDown' &&
      input.key.toLowerCase() === 'q' &&
      input.meta &&
      !input.control &&
      !input.alt

    if (isMacQuitShortcut) {
      event.preventDefault()
      // Closing the window quits the app, and asks about unsaved pages first.
      mainWindow?.close()
    }
  })

  // Closing the window quits the app. Extension pages may not open dialogs, not
  // even through `beforeunload`, so they are asked here about unsaved changes.
  let leaving = false
  let asking  = false
  mainWindow.on('close', (event) => {
    const window = mainWindow
    // Once the backend is stopped the app is quitting: staying would leave a dead window.
    if (leaving || !pythonBridge || !window) return
    const { frames } = window.webContents.mainFrame
    if (frames.length === 0) return
    event.preventDefault()
    if (asking) return
    asking = true
    void hasUnsavedExtensionPage(frames).then((unsaved) => {
      asking = false
      if (window.isDestroyed()) return
      leaving = !unsaved || dialog.showMessageBoxSync(window, {
        type:      'question',
        message:   'An extension page has unsaved changes.',
        detail:    'They will be lost if you leave now.',
        buttons:   ['Leave', 'Stay'],
        defaultId: 1,
        cancelId:  1,
      }) === 0
      if (leaving) window.close()
    })
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // The window only ever shows Modly's own pages: any other page loaded here
  // would get the app secret from the request hook. Links open in the browser.
  const rendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  const keepOnApp = (event: Electron.Event, url: string) => {
    if (isAppNavigation(url, rendererUrl)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  }
  mainWindow.webContents.on('will-navigate', keepOnApp)
  mainWindow.webContents.on('will-redirect', keepOnApp)

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.setName('Modly')
// An extension page could send data out in the names it makes Chromium look up
// (prefetch, WebRTC), which its CSP does not cover. Only the updater needs names.
app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')
app.commandLine.appendSwitch('host-resolver-rules',
  'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE github.com, EXCLUDE *.github.com, EXCLUDE *.githubusercontent.com')
// One call for every scheme: a second call drops the privileges of the first.
protocol.registerSchemesAsPrivileged([THUMBNAIL_CUSTOM_SCHEME, EXTENSION_PAGE_CUSTOM_SCHEME])

process.on('uncaughtException', (err) => {
  if ((err as NodeJS.ErrnoException).code === 'EPIPE') return
  logger.error(`Uncaught exception: ${err.stack ?? err.message}`)
  mainWindow?.webContents.send('app:error', err.stack ?? err.message)
})

process.on('unhandledRejection', (reason) => {
  const msg = String(reason)
  logger.error(`Unhandled rejection: ${msg}`)
  mainWindow?.webContents.send('app:error', msg)
})

app.whenReady().then(async () => {
  archiveCurrentSession()
  logger.info(`App started — version ${app.getVersion()}`)
  electronApp.setAppUserModelId('com.modly.app')

  // Clear Chromium disk cache on startup to recover from any corruption
  await session.defaultSession.clearCache()

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  restrictPagePermissions(session.defaultSession)
  handleThumbnailProtocol()
  handleExtensionPageProtocol((extensionId) => {
    const { extensionsDir } = getSettings(app.getPath('userData'))
    return [getBuiltinExtensionsDir(), extensionsDir]
      .map((dir) => join(dir, extensionId))
      .find((dir) => existsSync(dir)) ?? null
  })

  // Sync built-in extensions from app resources to userData
  syncBuiltinExtensions()

  // Finish or roll back interrupted extension swaps before the backend scans
  // the extensions directory. This must complete before PythonBridge starts.
  const extensionsDir = getSettings(app.getPath('userData')).extensionsDir
  try {
    await reconcileInterruptedExtensionInstalls(extensionsDir, logger)
  } catch (err) {
    logger.error(`[ext-recovery] Startup reconciliation failed: ${String(err)}`)
  }

  // Start Python FastAPI backend
  pythonBridge = new PythonBridge()
  pythonBridge.setWindowGetter(() => mainWindow)
  setupIpcHandlers(pythonBridge, () => mainWindow)
  initAutoUpdater(() => mainWindow)

  // The backend refuses requests from web pages, and the packaged window's
  // file:// pages look like one (Origin: null). The secret header proves they
  // are Modly. Adding it here covers every request of the window (axios,
  // fetch, SSE, three.js loaders, <img>) with no change in the renderer, which
  // never sees the secret. The filter has no port, which matches any port; the
  // backend's port is checked per request since it may change on a restart.
  // A session takes a single onBeforeSendHeaders listener: this is the only one.
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1/*', 'http://localhost/*'] },
    (details, callback) => {
      const port = pythonBridge?.getPort()
      // Only the app window's own requests, never another webContents, nor an
      // extension page: those are iframes, which share the window's webContents.
      const fromAppWindow = mainWindow !== null
        && details.webContentsId === mainWindow.webContents.id
        && details.frame === mainWindow.webContents.mainFrame
      if (fromAppWindow && port !== undefined && isApiRequest(details.url, port)) {
        details.requestHeaders[APP_HEADER] = getAppSecret()
      }
      callback({ requestHeaders: details.requestHeaders })
    },
  )

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // Modly holds a multi-GB Python subprocess; leaving it running in the
  // Dock after the window closes (the Mac default) is the wrong behavior
  // for this app. Closing the window means quit.
  app.quit()
})

app.on('before-quit', (event) => {
  if (!pythonBridge) return
  event.preventDefault()
  pythonBridge.stop().finally(() => {
    pythonBridge = null
    app.quit()
  })
})
