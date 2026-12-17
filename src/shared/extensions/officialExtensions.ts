// Extensions published by Lightning Pixel that the Extensions page offers to
// install. The list ships with the app on purpose: showing it makes no network
// request. Installing one is the same GitHub install as pasting its URL.

export type OperatingSystem = 'win32' | 'darwin' | 'linux'

export const OS_NAMES: Record<OperatingSystem, string> = {
  win32: 'Windows', darwin: 'macOS', linux: 'Linux',
}

/** The computer Modly runs on: `process.platform` and `process.arch`. */
export interface Host {
  platform: string
  arch:     string
}

export interface OfficialExtension {
  /** `id` in the repository's manifest.json, used to tell whether it is installed */
  id:          string
  type:        'model' | 'process'
  name:        string
  author:      string
  description: string
  /** GitHub repository it is installed from */
  source:      string
  /** Operating systems its setup works on */
  platforms:   readonly OperatingSystem[]
  /** `process.arch` values it is limited to; any when omitted */
  architectures?: readonly string[]
}

export const OFFICIAL_EXTENSIONS: readonly OfficialExtension[] = [
  {
    id:          'hunyuan3d-mini',
    type:        'model',
    name:        'Hunyuan3D 2 Mini',
    author:      'Lightning Pixel',
    description: 'Lightweight image-to-mesh model (0.6B parameters) for fast generation. Mesh only, no textures.',
    source:      'https://github.com/lightningpixel/modly-hunyuan3d-mini-extension',
    platforms:   ['win32', 'darwin', 'linux'],
  },
  {
    id:          'hunyuan3d-mini-turbo',
    type:        'model',
    name:        'Hunyuan3D 2 Mini Turbo',
    author:      'Lightning Pixel',
    description: 'Turbo variant of Hunyuan3D 2 Mini that needs fewer steps per mesh. Mesh only, no textures.',
    source:      'https://github.com/lightningpixel/modly-hunyuan3d-mini-turbo-extension',
    platforms:   ['win32', 'darwin', 'linux'],
  },
  {
    id:          'trellis2',
    type:        'model',
    name:        'Trellis.2 GGUF',
    author:      'Lightning Pixel',
    description: 'Quantized image-to-3D with mesh and texture nodes. Needs an NVIDIA GPU with about 6–10 GB of VRAM.',
    source:      'https://github.com/lightningpixel/modly-trellis2-gguf-extension',
    // Its setup.py requires the cumesh and flex-gemm CUDA wheels, which are
    // published for x86-64 Windows and Linux only.
    platforms:     ['win32', 'linux'],
    architectures: ['x64'],
  },
]

function normalizeSource(source: string): string {
  return source.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')
}

/** The official extension published at this repository URL, if any. */
export function findOfficialExtension(source: unknown): OfficialExtension | undefined {
  if (typeof source !== 'string') return undefined
  const normalized = normalizeSource(source)
  return OFFICIAL_EXTENSIONS.find((official) => normalizeSource(official.source) === normalized)
}

export function isOfficialExtensionSource(source: unknown): boolean {
  return findOfficialExtension(source) !== undefined
}

/** Why it cannot be installed on this computer; null when it can, or the computer is not known yet. */
export function unsupportedReason(
  extension: OfficialExtension | undefined,
  host: Host | null,
): string | null {
  if (!extension || !host) return null
  if (!(extension.platforms as readonly string[]).includes(host.platform)) {
    return `Not supported on ${OS_NAMES[host.platform as OperatingSystem] ?? host.platform}`
  }
  if (extension.architectures && !extension.architectures.includes(host.arch)) {
    return `Needs an ${extension.architectures.join(' or ')} processor`
  }
  return null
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
