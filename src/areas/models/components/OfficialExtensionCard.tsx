import type { OfficialExtension } from '@shared/extensions/officialExtensions'
import { ICONS, StatusBadge, TypePill } from './extensionShared'
import { OsIcons } from './OsIcons'

interface Props {
  extension:        OfficialExtension
  /** Why this computer cannot run it */
  unsupported?:     string
  /** Set while this extension is installing */
  progressLabel?:   string
  progressMessage?: string
  error?:           string
  disabled?:        boolean
  onInstall:        () => void
}

/** An official extension that is not installed yet. */
export function OfficialExtensionCard({
  extension, unsupported, progressLabel, progressMessage, error, disabled, onInstall,
}: Props): JSX.Element {
  const isModel = extension.type === 'model'
  const installing = progressLabel !== undefined

  return (
    <div className="flex flex-col min-h-[218px] p-4 rounded-2xl bg-zinc-900/30 border border-dashed border-zinc-800">
      <div className="flex items-start gap-3">
        <div className={`shrink-0 w-10 h-10 p-2.5 rounded-[11px] bg-zinc-800 ring-1 ring-inset ring-zinc-700/50 ${isModel ? 'text-accent-light' : 'text-emerald-400'}`}>
          {isModel ? ICONS.spark : ICONS.cube}
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
              <span className="text-sm font-semibold text-zinc-100 truncate">{extension.name}</span>
              <OsIcons platforms={extension.platforms} />
            </span>
            <TypePill type={extension.type} />
          </div>
          <div className="flex items-center gap-1.5 mt-1 text-[11px] text-zinc-600 flex-wrap">
            <span>{extension.author}</span>
            <span className="opacity-50">·</span>
            <span className="inline-flex items-center gap-1 text-zinc-500">
              <span className="w-[11px] h-[11px] text-accent-light">{ICONS.shield}</span>
              Official
            </span>
          </div>
        </div>
      </div>

      <p className="mt-3 text-xs leading-5 text-zinc-500">{extension.description}</p>

      <button
        type="button"
        onClick={() => window.electron.shell.openExternal(extension.source)}
        className="mt-2 self-start text-[11px] text-zinc-600 hover:text-zinc-300 hover:underline"
      >
        View on GitHub
      </button>

      {installing && progressMessage && (
        <p className="mt-2 text-[10px] text-zinc-500 truncate">{progressMessage}</p>
      )}

      {error && (
        <div role="alert" className="mt-2 max-h-24 overflow-y-auto px-2.5 py-1.5 rounded-lg bg-red-950/30 border border-red-800/30">
          <p className="text-[10px] text-red-400 whitespace-pre-wrap break-words">{error}</p>
        </div>
      )}

      <div className="mt-auto pt-3 flex items-center justify-between gap-2">
        <StatusBadge tone={installing ? 'violet' : 'amber'}>
          {installing ? 'Installing…' : unsupported ?? 'Not installed'}
        </StatusBadge>
        <button
          type="button"
          onClick={onInstall}
          disabled={disabled || !!unsupported}
          title={unsupported}
          aria-label={`Install ${extension.name}`}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-accent/15 text-accent-light ring-1 ring-inset ring-accent/30 hover:bg-accent hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-accent/15 disabled:hover:text-accent-light"
        >
          <span className="w-3 h-3">{ICONS.download}</span>
          {progressLabel ?? (error ? 'Retry install' : 'Install')}
        </button>
      </div>
    </div>
  )
}
