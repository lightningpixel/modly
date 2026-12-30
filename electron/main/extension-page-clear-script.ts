/**
 * The page behind /__modly/clear.html: it erases what an extension page stored,
 * then tells the app. Electron's clearStorageData and clearData leave the data
 * of an embedded modly-ext:// page in place without an error, so the origin has
 * to erase it itself, from an iframe (see src/shared/pages/clearPageData.ts).
 *
 * It waits for the app's order: any extension page can navigate its own frame
 * here, under another extension's id, and must not erase that one's data.
 */
export const EXTENSION_PAGE_CLEAR_HTML = '<!doctype html><script src="/__modly/clear.js"></script>'

export const EXTENSION_PAGE_CLEAR_SCRIPT = /* js */ `(() => {
  'use strict'
  const deleteDatabase = (name) => new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
  window.addEventListener('message', async function onOrder(event) {
    if (event.source !== window.parent || !event.data || event.data.type !== 'modly:clear') return
    window.removeEventListener('message', onOrder)
    let error = null
    try {
      await clear()
    } catch (cause) {
      error = String(cause)
    }
    window.parent.postMessage({ type: 'modly:cleared', error }, '*')
  })
  async function clear() {
    localStorage.clear()
    for (const { name } of await indexedDB.databases()) await deleteDatabase(name)
    // These two can be unavailable in this origin: then they hold nothing.
    const cacheNames = await Promise.resolve().then(() => caches.keys()).catch(() => [])
    for (const name of cacheNames) await caches.delete(name)
    const root = await Promise.resolve().then(() => navigator.storage.getDirectory()).catch(() => null)
    if (root) for await (const name of root.keys()) await root.removeEntry(name, { recursive: true })
  }
})()
`
