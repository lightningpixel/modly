import { protocol, type CustomScheme } from 'electron'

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
