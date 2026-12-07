import { useEffect, useState } from 'react'
import { useAppStore } from '@shared/stores/appStore'
import { readStartPage, writeStartPage, type StartPage } from '@shared/pages/startPage'
import { Section, Card, Row, Toggle, SegmentedControl } from '@shared/ui'

const START_PAGE_OPTIONS: { value: StartPage; label: string }[] = [
  { value: 'home', label: 'Home' },
  { value: 'generate', label: 'Generate' },
]

export function ApplicationSection(): JSX.Element {
  const { showRamIndicator, setShowRamIndicator, showVramIndicator, setShowVramIndicator } = useAppStore()
  const [startPage, setStartPage] = useState<StartPage>(readStartPage)

  function changeStartPage(page: StartPage) {
    setStartPage(page)
    writeStartPage(page)
  }

  return (
    <Section title="Application" subtitle="General application settings.">
      <div className="flex flex-col gap-4">
        <Card title="Interface">
          <Row
            label="Start page"
            description="The page Modly opens on."
          >
            <SegmentedControl value={startPage} onChange={changeStartPage} options={START_PAGE_OPTIONS} ariaLabel="Start page" />
          </Row>
          <Row
            label="RAM indicator"
            description="Show live memory usage in the top bar."
          >
            <Toggle value={showRamIndicator} onChange={setShowRamIndicator} />
          </Row>
          <Row
            label="VRAM indicator"
            description="Show live GPU memory usage in the top bar. NVIDIA only; counts every app using the GPU."
          >
            <Toggle value={showVramIndicator} onChange={setShowVramIndicator} />
          </Row>
        </Card>
        <NetworkCard />
      </div>
    </Section>
  )
}

/**
 * The only network request Modly makes without being asked: the update check.
 * Everything else (model downloads, extension installs, cloud providers) starts
 * from a user action. The installer's privacy notice describes it.
 * Automatic updates are off on macOS (unsigned build), so the card is hidden there.
 */
function NetworkCard(): JSX.Element | null {
  const [autoUpdateCheck, setAutoUpdateCheck] = useState(true)
  const [updatesSupported, setUpdatesSupported] = useState(false)

  useEffect(() => {
    window.electron.settings.get().then((s) => setAutoUpdateCheck(s.autoUpdateCheck !== false)).catch(() => {})
    window.electron.app.info().then((info) => setUpdatesSupported(info.platform !== 'darwin')).catch(() => {})
  }, [])

  function changeAutoUpdateCheck(value: boolean) {
    setAutoUpdateCheck(value)
    window.electron.settings.set({ autoUpdateCheck: value }).catch(() => setAutoUpdateCheck(!value))
  }

  if (!updatesSupported) return null

  return (
    <Card
      title="Network"
      description="Modly only connects on its own to check for updates. Model downloads, extension installs and cloud providers only connect when you use them."
    >
      <Row
        label="Check for updates automatically"
        description="Ask GitHub for a new Modly version at startup and every 2 hours. When off, download new versions from GitHub yourself."
      >
        <Toggle value={autoUpdateCheck} onChange={changeAutoUpdateCheck} />
      </Row>
    </Card>
  )
}
