import { Suspense, lazy, type ComponentType, type LazyExoticComponent } from 'react'
import { useNavStore } from '@shared/stores/navStore'
import { PAGES, getPage, isExtensionPage, type BuiltinPage, type PageDefinition } from '@shared/pages/pageRegistry'
import ExtensionPages from '@shared/pages/ExtensionPages'

// One lazy component per registered page, made once.
const COMPONENTS = {} as Record<BuiltinPage, LazyExoticComponent<ComponentType>>
for (const page of PAGES as readonly PageDefinition[]) COMPONENTS[page.id as BuiltinPage] = lazy(page.load)

function BuiltinPageView({ page }: { page: BuiltinPage }): JSX.Element {
  const PageComponent = COMPONENTS[page]

  return (
    <Suspense fallback={null}>
      <div className={getPage(page).wrapperClass}>
        <PageComponent />
      </div>
    </Suspense>
  )
}

export default function Router(): JSX.Element {
  const currentPage = useNavStore((s) => s.currentPage)

  return (
    <>
      {!isExtensionPage(currentPage) && <BuiltinPageView page={currentPage} />}
      <ExtensionPages />
    </>
  )
}
