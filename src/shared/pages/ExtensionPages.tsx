import { useEffect, useRef } from 'react'
import { useExtensionsStore } from '@shared/stores/extensionsStore'
import { useNavStore } from '@shared/stores/navStore'
import type { PageExtension } from '@shared/types/electron.d'
import { answerPageCall, PAGE_API_VERSION, type PageBridgeHost } from './extensionPageBridge'
import { extensionPage } from './pageRegistry'

const HOST: PageBridgeHost = {
  list: () => window.electron.extensions.listPageAssets(),
  read: (path) => window.electron.extensions.readPageAsset(path),
  save: (request) => window.electron.extensions.savePageAsset(request),
}

function ExtensionPageFrame({ ext, active }: { ext: PageExtension; active: boolean }): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    const origin = `modly-ext://${ext.id}`
    let port: MessagePort | null = null

    // The page's host script says hello each time it loads, and gets a private
    // port in return: later messages need no origin check.
    function onMessage(event: MessageEvent): void {
      const page = frameRef.current?.contentWindow
      if (!page || event.source !== page || event.origin !== origin || event.data?.type !== 'modly:hello') return
      port?.close()
      const channel = new MessageChannel()
      const own = channel.port1
      port = own
      own.onmessage = async ({ data }) => {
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
    }

    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('message', onMessage)
      port?.close()
    }
  }, [ext.id])

  return (
    <iframe
      ref={frameRef}
      title={ext.name}
      src={`modly-ext://${ext.id}/`}
      // No popups, no top navigation. allow-same-origin keeps the page's own
      // origin (not the app's); allow-modals is what lets `beforeunload` work.
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-pointer-lock"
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

  return (
    <>
      {extensions
        .filter((ext) => !ext.corrupted && opened.includes(extensionPage(ext.id)))
        .map((ext) => (
          <ExtensionPageFrame
            key={`${ext.id}:${revisions[ext.id] ?? 0}`}
            ext={ext}
            active={currentPage === extensionPage(ext.id)}
          />
        ))}
    </>
  )
}
