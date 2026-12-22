import { SseProgressBar } from '@shared/components/ui/SseProgressBar'
import { stepLabel, type SetupCard } from './imageOps'

/** Popover dialog for an image op's one-time runtime/model download. */
export function SetupCardView({ card, message, onDownload, onClose }: {
  card: Exclude<SetupCard, { phase: 'hidden' | 'checking' }>
  message: string
  onDownload: () => void
  onClose: () => void
}): JSX.Element {
  return (
    <div role="dialog" aria-label="One-time download"
      className="absolute top-full right-0 z-30 mt-2 flex w-80 flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3.5 shadow-xl shadow-black/40">
      {card.phase === 'confirm' && (
        <>
          <p className="text-xs leading-relaxed text-zinc-300">{message}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100">
              Cancel
            </button>
            <button type="button" onClick={onDownload}
              className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark">
              Download
            </button>
          </div>
        </>
      )}
      {card.phase === 'installing' && (
        <>
          <p className="text-xs font-medium text-zinc-200">{stepLabel(card) ?? 'Setting up…'}</p>
          <SseProgressBar event={card.event} />
          <p className="text-[11px] text-zinc-500">This happens once. It will run as soon as it is done.</p>
        </>
      )}
      {card.phase === 'error' && (
        <>
          <p role="alert" className="text-xs leading-relaxed text-red-300">{card.message}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-100">
              Close
            </button>
            <button type="button" onClick={onDownload}
              className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-accent-dark">
              Retry
            </button>
          </div>
        </>
      )}
    </div>
  )
}
