// Extensions published by Lightning Pixel that the Extensions page offers to
// install. The list ships with the app on purpose: showing it makes no network
// request. Installing one is the same GitHub install as pasting its URL.

export interface OfficialExtension {
  /** `id` in the repository's manifest.json, used to tell whether it is installed */
  id:          string
  type:        'model' | 'process'
  name:        string
  author:      string
  description: string
  /** GitHub repository it is installed from */
  source:      string
  /** `process.platform` values its setup cannot work on */
  unsupportedPlatforms?: string[]
}

export const OFFICIAL_EXTENSIONS: readonly OfficialExtension[] = [
  {
    id:          'hunyuan3d-mini',
    type:        'model',
    name:        'Hunyuan3D 2 Mini',
    author:      'Lightning Pixel',
    description: 'Lightweight image-to-mesh model (0.6B parameters) for fast generation. Mesh only, no textures.',
    source:      'https://github.com/lightningpixel/modly-hunyuan3d-mini-extension',
  },
  {
    id:          'trellis2',
    type:        'model',
    name:        'Trellis.2 GGUF',
    author:      'Lightning Pixel',
    description: 'Quantized image-to-3D with mesh and texture nodes. Needs an NVIDIA GPU with about 6–10 GB of VRAM.',
    source:      'https://github.com/lightningpixel/modly-trellis2-gguf-extension',
    // Its setup.py requires CUDA wheels, which do not exist for macOS.
    unsupportedPlatforms: ['darwin'],
  },
]

function normalizeSource(source: string): string {
  return source.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')
}

export function isOfficialExtensionSource(source: unknown): boolean {
  if (typeof source !== 'string') return false
  const normalized = normalizeSource(source)
  return OFFICIAL_EXTENSIONS.some((official) => normalizeSource(official.source) === normalized)
}

/** Official extensions that nothing installed already provides, by id or repository. */
export function missingOfficialExtensions(
  installed: readonly { id: string; source?: string }[],
): OfficialExtension[] {
  return OFFICIAL_EXTENSIONS.filter((official) => !installed.some((extension) =>
    extension.id === official.id
    || (typeof extension.source === 'string'
      && normalizeSource(extension.source) === normalizeSource(official.source)),
  ))
}
