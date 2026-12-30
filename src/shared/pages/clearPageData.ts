const TIMEOUT_MS = 10_000

/**
 * Erases what an extension page stored (localStorage, IndexedDB…). Call it once
 * the page is closed: a page still open would hold its databases.
 */
export function clearPageData(extensionId: string): Promise<void> {
  const origin = `modly-ext://${extensionId}`
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  frame.style.display = 'none'
  frame.src = `${origin}/__modly/clear.html`

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish('no answer from the page'), TIMEOUT_MS)

    function finish(error: string | null): void {
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      frame.remove()
      if (error) reject(new Error(error))
      else resolve()
    }

    function onMessage(event: MessageEvent): void {
      if (event.source !== frame.contentWindow || event.origin !== origin || event.data?.type !== 'modly:cleared') return
      finish(event.data.error)
    }

    window.addEventListener('message', onMessage)
    // The page erases nothing until told to (see extension-page-clear-script.ts).
    frame.addEventListener('load', () => frame.contentWindow?.postMessage({ type: 'modly:clear' }, origin))
    document.body.appendChild(frame)
  })
}
