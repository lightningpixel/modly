import { protocol, type CustomScheme, type Session, type WebContents } from 'electron'

import { EXTENSION_PAGE_SCHEME, respondToExtensionPageRequest } from './extension-pages'

/** `standard` gives each page a real origin, and with it modules, IndexedDB and localStorage. */
export const EXTENSION_PAGE_CUSTOM_SCHEME: CustomScheme = {
  scheme: EXTENSION_PAGE_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}

export function handleExtensionPageProtocol(findExtensionDir: (extensionId: string) => string | null): void {
  protocol.handle(EXTENSION_PAGE_SCHEME, async (request) => {
    const { status, body, headers } = await respondToExtensionPageRequest(request.url, findExtensionDir)
    return new Response(body as ConstructorParameters<typeof Response>[0], { status, headers })
  })
}

/**
 * Without a handler, Electron grants every permission (notifications, opening
 * other apps…). The app window keeps that; the frames in it, which are all
 * extension pages, only get the pointer lock that 3D navigation needs.
 */
export function restrictPagePermissions(session: Session): void {
  const allowed = (permission: string, isMainFrame: boolean): boolean => isMainFrame || permission === 'pointerLock'
  session.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(allowed(permission, details.isMainFrame)))
  session.setPermissionCheckHandler((_contents, permission, _origin, details) =>
    allowed(permission, details.isMainFrame))
}

/**
 * WebRTC ignores the CSP of a page. With this policy it only goes through the
 * proxy, and the proxy leads nowhere. Only the window uses this session, for
 * Modly's own addresses: the updater has its own, and axios does not use any.
 */
export async function restrictPageNetwork(contents: WebContents): Promise<void> {
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  await contents.session.setProxy({
    mode: 'fixed_servers',
    proxyRules: 'http://127.0.0.1:9',
    // <-loopback>: no exception for local addresses but the ones listed.
    proxyBypassRules: '<-loopback>;http://127.0.0.1;http://localhost;ws://localhost',
  })
}
