import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '@shared/stores/appStore'
import { useExtensionsStore } from '@shared/stores/extensionsStore'
import { useNavStore } from '@shared/stores/navStore'
import type { PageExtension } from '@shared/types/electron.d'
import type { PageTask } from '@shared/types/pageTasks'
import { answerPageCall, PAGE_API_VERSION, type PageBridgeHost } from './extensionPageBridge'
import { extensionPage } from './pageRegistry'

const HOST: PageBridgeHost = {
  list: () => window.electron.extensions.listPageAssets(),
  read: (path) => window.electron.extensions.readPageAsset(path),
  save: (request) => window.electron.extensions.savePageAsset(request),
  project: (extensionId, request) => window.electron.extensions.pageProject(extensionId, request),
  task: (extensionId, request) => window.electron.extensions.pageTask(extensionId, request),
}

const STOPPED = {
  'refused':      'was closed: it uses more disk space than you allowed.',
  'not-answered': 'was closed: it kept filling the disk before you answered.',
  'disk-full':    'was closed: less than 5 GB is left on the disk.',
}

/** Closes the pages that use too much disk space. */
function useStoppedPages(): void {
  useEffect(() => {
    window.electron.extensions.onPageStopped(({ extensionId, reason }) => {
      const name = useExtensionsStore.getState().pageExtensions.find((ext) => ext.id === extensionId)?.name ?? extensionId
      useNavStore.getState().closeExtensionPage(extensionId)
      useAppStore.getState().showToast(`${name} ${STOPPED[reason]}`, 10_000)
    })
    return () => window.electron.extensions.offPageStopped()
  }, [])
}

type TaskListener = (task: PageTask) => void
/** The loaded pages, by extension id. */
const taskListeners = new Map<string, TaskListener>()

/** Hands each task's news to the page that started it, if it is loaded. */
function useTaskNews(): void {
  useEffect(() => {
    window.electron.extensions.onPageTaskChanged(({ extensionId, task }) => taskListeners.get(extensionId)?.(task))
    return () => window.electron.extensions.offPageTaskChanged()
  }, [])
}

/** False while the window is minimized or hidden. */
function useWindowVisible(): boolean {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    window.electron.window.onVisibleChange(setVisible)
    return () => window.electron.window.offVisibleChange()
  }, [])
  return visible
}

function ExtensionPageFrame({ ext, active, windowVisible }: {
  ext: PageExtension
  active: boolean
  windowVisible: boolean
}): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const visible = active && windowVisible
  const visibleRef = useRef(visible)
  const portRef = useRef<MessagePort | null>(null)
  // Set once the loaded page listens for files to open.
  const [acceptsOpen, setAcceptsOpen] = useState(false)
  const file = useNavStore((s) => s.pageFiles[ext.id])

  useEffect(() => {
    const origin = `modly-ext://${ext.id}`

    // The page's host script says hello each time it loads, and gets a private
    // port in return: later messages need no origin check.
    function onMessage(event: MessageEvent): void {
      const page = frameRef.current?.contentWindow
      if (!page || event.source !== page || event.origin !== origin || event.data?.type !== 'modly:hello') return
      portRef.current?.close()
      setAcceptsOpen(false)
      const channel = new MessageChannel()
      const own = channel.port1
      portRef.current = own
      own.onmessage = async ({ data }) => {
        if (data?.event === 'accepts-open') { setAcceptsOpen(true); return }
        const reply = await answerPageCall(ext.id, data, HOST)
        if (!reply) return
        const bytes = 'result' in reply && reply.result instanceof Uint8Array ? [reply.result.buffer] : []
        own.postMessage(reply, bytes)
      }
      page.postMessage(
        { type: 'modly:connect', info: { extensionId: ext.id, apiVersion: PAGE_API_VERSION } },
        origin,
        [channel.port2],
      )
      own.postMessage({ event: 'visibility', visible: visibleRef.current })
    }

    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('message', onMessage)
      portRef.current?.close()
      portRef.current = null
    }
  }, [ext.id])

  useEffect(() => {
    const tell: TaskListener = (task) => portRef.current?.postMessage({ event: 'task', task })
    taskListeners.set(ext.id, tell)
    return () => { if (taskListeners.get(ext.id) === tell) taskListeners.delete(ext.id) }
  }, [ext.id])

  useEffect(() => {
    visibleRef.current = visible
    portRef.current?.postMessage({ event: 'visibility', visible })
  }, [visible])

  useEffect(() => {
    if (!acceptsOpen || !file || !portRef.current) return
    useNavStore.getState().takePageFile(ext.id)
    portRef.current.postMessage({ event: 'open', file }, [file.bytes.buffer])
  }, [acceptsOpen, file, ext.id])

  return (
    <iframe
      ref={frameRef}
      title={ext.name}
      src={`modly-ext://${ext.id}/`}
      // No popups, no top navigation, no dialogs: an alert would freeze the app.
      // allow-same-origin keeps the page's own origin (not the app's).
      sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock"
      className={active ? 'flex-1 border-0' : 'hidden'}
    />
  )
}

/**
 * The extension pages opened so far. They stay mounted when another page shows:
 * an editor keeps its state, and a hidden iframe stops rendering by itself.
 */
export default function ExtensionPages(): JSX.Element {
  const currentPage = useNavStore((s) => s.currentPage)
  const opened      = useNavStore((s) => s.openedExtensionPages)
  const extensions  = useExtensionsStore((s) => s.pageExtensions)
  const revisions   = useExtensionsStore((s) => s.pageRevisions)
  const windowVisible = useWindowVisible()
  useStoppedPages()
  useTaskNews()

  return (
    <>
      {extensions
        .filter((ext) => !ext.corrupted && opened.includes(extensionPage(ext.id)))
        .map((ext) => (
          <ExtensionPageFrame
            key={`${ext.id}:${revisions[ext.id] ?? 0}`}
            ext={ext}
            active={currentPage === extensionPage(ext.id)}
            windowVisible={windowVisible}
          />
        ))}
    </>
  )
}
