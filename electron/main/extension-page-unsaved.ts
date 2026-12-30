import { EXTENSION_PAGE_SCHEME } from './extension-pages'

interface PageFrame {
  url: string
  executeJavaScript(code: string): Promise<unknown>
}

// Runs the page's own `beforeunload` handlers without unloading it. The event
// must be a BeforeUnloadEvent: handlers can also answer through `returnValue`.
const ASK_PAGE = `(() => {
  const event = document.createEvent('BeforeUnloadEvent')
  event.initEvent('beforeunload', false, true)
  window.dispatchEvent(event)
  return event.defaultPrevented || event.returnValue !== ''
})()`

/**
 * Whether an open extension page would warn about unsaved changes. Quitting the
 * app, unlike closing its window, never asks. A page that does not answer may
 * hold unsaved work, so it counts as such.
 */
export async function hasUnsavedExtensionPage(frames: readonly PageFrame[], timeoutMs = 2000): Promise<boolean> {
  const answers = await Promise.all(frames
    .filter((frame) => frame.url.startsWith(`${EXTENSION_PAGE_SCHEME}://`))
    .map((frame) => {
      let timer: ReturnType<typeof setTimeout>
      const noAnswer = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs) })
      const answer = frame.executeJavaScript(ASK_PAGE).then((unsaved) => unsaved !== false, () => true)
      return Promise.race([answer, noAnswer]).finally(() => clearTimeout(timer))
    }))
  return answers.includes(true)
}
