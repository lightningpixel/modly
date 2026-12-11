import { useEffect, useMemo, useState } from 'react'
import {
  DISCORD_URL,
  DOCS_URL,
  claimWhatsNewHighlight,
  dismissWhatsNewHighlight,
  resolveReleaseNotes,
} from './whatsNew'

function openExternalLink(url: string): void {
  if (window.electron?.shell?.openExternal) {
    void window.electron.shell.openExternal(url)
    return
  }
  window.open(url, '_blank')
}

function ExternalArrow(): JSX.Element {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  )
}

export default function WhatsNewPanel(): JSX.Element | null {
  const [version, setVersion] = useState<string>('')
  const [expanded, setExpanded] = useState<boolean>(false)
  const [highlighted, setHighlighted] = useState<boolean>(false)

  useEffect(() => {
    let active = true
    window.electron.app.info()
      .then(({ version: installed }) => {
        if (!active || !installed) return
        setVersion(installed)
        const shouldHighlight = claimWhatsNewHighlight(installed)
        setHighlighted(shouldHighlight)
        setExpanded(shouldHighlight)
      })
      .catch(() => { /* leave hidden if app info cannot be read */ })
    return () => { active = false }
  }, [])

  const notes = useMemo(
    () => (version ? resolveReleaseNotes(version) : null),
    [version],
  )

  if (!notes) return null

  function toggleExpanded(): void {
    if (expanded) {
      if (highlighted) {
        dismissWhatsNewHighlight(version)
        setHighlighted(false)
      }
      setExpanded(false)
    } else {
      setExpanded(true)
    }
  }

  function handleCollapse(): void {
    if (highlighted) {
      dismissWhatsNewHighlight(version)
      setHighlighted(false)
    }
    setExpanded(false)
  }

  return (
    <section
      aria-label="What's new"
      className={`overflow-hidden rounded-xl border transition-colors ${
        highlighted
          ? 'border-accent/40 bg-gradient-to-br from-accent/10 via-zinc-900/70 to-zinc-900/50'
          : 'border-zinc-800 bg-zinc-900/40'
      }`}
    >
      {/* Header row — always visible, compact when collapsed */}
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          aria-controls="whats-new-panel-body"
          className="group flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
              highlighted
                ? 'bg-accent/20 text-accent-light'
                : 'bg-zinc-800/80 text-zinc-400 group-hover:text-zinc-200'
            }`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z" />
              <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
            </svg>
          </span>

          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-[13px] font-semibold text-zinc-100">What&apos;s new</span>
            {notes.version && (
              <span className="rounded-md bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
                v{notes.version}
              </span>
            )}
            {highlighted && (
              <span className="rounded-md border border-accent/35 bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent-light">
                Updated
              </span>
            )}
            {!expanded && (
              <span className="hidden truncate text-xs text-zinc-500 sm:inline">
                {notes.title}
              </span>
            )}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {!expanded && (
            <>
              <button
                type="button"
                onClick={() => openExternalLink(DOCS_URL)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
              >
                Docs
                <ExternalArrow />
              </button>
              <button
                type="button"
                onClick={() => openExternalLink(DISCORD_URL)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
              >
                Discord
                <ExternalArrow />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={toggleExpanded}
            aria-label={expanded ? "Collapse What's new" : "Expand What's new"}
            aria-expanded={expanded}
            aria-controls="whats-new-panel-body"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
        </div>
      </div>

      {/* Expanded release notes */}
      {expanded && (
        <div
          id="whats-new-panel-body"
          className="flex flex-col gap-4 border-t border-zinc-800/80 px-4 py-4"
        >
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-zinc-100">{notes.title}</h3>
              {notes.date && (
                <span className="font-mono text-[11px] text-zinc-500">{notes.date}</span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">{notes.summary}</p>
          </div>

          {notes.highlights.length > 0 && (
            <ul className="flex flex-col gap-1.5 pl-4 text-xs leading-relaxed text-zinc-300 list-disc marker:text-zinc-600">
              {notes.highlights.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/70 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => openExternalLink(DOCS_URL)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700/70 bg-zinc-800/80 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
              >
                Documentation
                <ExternalArrow />
              </button>
              <button
                type="button"
                onClick={() => openExternalLink(DISCORD_URL)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700/70 bg-zinc-800/80 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800"
              >
                Join Discord
                <ExternalArrow />
              </button>
              <button
                type="button"
                onClick={() => openExternalLink(notes.releaseUrl)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-200"
              >
                Full release notes
                <ExternalArrow />
              </button>
            </div>

            <button
              type="button"
              onClick={handleCollapse}
              className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
            >
              {highlighted ? 'Got it' : 'Collapse'}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
