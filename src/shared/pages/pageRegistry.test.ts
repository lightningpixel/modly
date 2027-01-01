import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PAGES, PAGE_GROUPS, PAGE_IDS, extensionPage, extensionSidebarPage, getPage, isExtensionPage, isPage, pagesByGroup, pagesOpening, type PageDefinition,
} from './pageRegistry'
import { useNavStore } from '../stores/navStore'
import { useExtensionsStore, type PageExtension } from '../stores/extensionsStore'

const page = (id: string, group: PageDefinition['group']): PageDefinition => ({
  id, label: id, group, icon: [], load: async () => ({ default: () => null }), wrapperClass: '',
})

test('page ids are unique and every page has a known group, a label and an icon', () => {
  assert.equal(new Set(PAGE_IDS).size, PAGES.length)
  for (const p of PAGES) {
    assert.ok(PAGE_GROUPS.includes(p.group), p.id)
    assert.ok(p.label, p.id)
    assert.ok(p.icon.length > 0, p.id)
    assert.equal(typeof p.load, 'function', p.id)
  }
})

test('the pages keep their ids, labels and sidebar order', () => {
  assert.deepEqual(
    pagesByGroup().map((s) => [s.group, s.pages.map((p) => `${p.id}:${p.label}`)]),
    [
      ['home', ['home:Home']],
      ['create', ['generate:Generate', 'image-studio:Image Studio', 'workflows:Workflows']],
      ['manage', ['library:Library']],
      ['system', ['models:Extensions', 'settings:Settings']],
    ],
  )
})

test('pagesByGroup follows PAGE_GROUPS order, keeps registry order inside a group, and skips empty groups', () => {
  const sections = pagesByGroup([page('b', 'system'), page('a', 'create'), page('h', 'home'), page('c', 'create')])
  assert.deepEqual(sections.map((s) => [s.group, s.pages.map((p) => p.id)]), [
    ['home', ['h']],
    ['create', ['a', 'c']],
    ['system', ['b']],
  ])
})

test('isPage and getPage', () => {
  assert.ok(isPage('models'))
  assert.ok(!isPage('nope'))
  assert.ok(!isPage(undefined))
  assert.equal(getPage('models').label, 'Extensions')
})

test('navigate sets the page and its params, and a plain navigate clears stale params', () => {
  const nav = useNavStore.getState()
  nav.navigate('workflows', { run: 'r1' })
  assert.equal(useNavStore.getState().currentPage, 'workflows')
  assert.deepEqual(useNavStore.getState().params, { run: 'r1' })
  nav.navigate('settings')
  assert.equal(useNavStore.getState().params, null)
})

test('openExtension is navigate to the Extensions page on that extension', () => {
  useNavStore.getState().openExtension('hunyuan')
  assert.equal(useNavStore.getState().currentPage, 'models')
  assert.deepEqual(useNavStore.getState().params, { extension: 'hunyuan' })
  useNavStore.getState().clearParams()
  assert.equal(useNavStore.getState().params, null)
})

test('extension pages get their own sidebar group, above the system pages', () => {
  const sketch = extensionSidebarPage({ id: 'sketch-editor', name: 'Sketch Editor', icon: 'M4 5h16' })
  assert.deepEqual(sketch, { id: 'ext:sketch-editor', label: 'Sketch Editor', group: 'extensions', icon: [['path', { d: 'M4 5h16' }]] })
  assert.ok(extensionSidebarPage({ id: 'x', name: 'X' }).icon.length > 0)
  assert.deepEqual(pagesByGroup([...PAGES, sketch]).map((s) => s.group), ['home', 'create', 'manage', 'extensions', 'system'])
  assert.ok(isExtensionPage(extensionPage('sketch-editor')))
  assert.ok(!isExtensionPage('models'))
  // The agent only goes to the app's own pages.
  assert.ok(!isPage(extensionPage('sketch-editor')))
})

test('an extension page stays opened once visited', () => {
  const nav = useNavStore.getState()
  nav.navigate('ext:sketch-editor')
  nav.navigate('home')
  nav.navigate('ext:sketch-editor')
  assert.equal(useNavStore.getState().currentPage, 'ext:sketch-editor')
  assert.deepEqual(useNavStore.getState().openedExtensionPages, ['ext:sketch-editor'])
})

test('uninstalling the page on screen closes it and shows the Extensions page', () => {
  const ext = (id: string): PageExtension => ({ type: 'page', id, name: id, trusted: false, builtin: false, entry: 'index.html', nodes: [] })
  const nav = useNavStore.getState()
  useNavStore.setState({ openedExtensionPages: [] })
  useExtensionsStore.setState({ pageExtensions: [ext('sketch-editor'), ext('viewer')] })
  nav.navigate('ext:viewer')
  nav.navigate('ext:sketch-editor')

  // Reloading the list with the page still installed changes nothing.
  useExtensionsStore.setState({ pageExtensions: [ext('sketch-editor'), ext('viewer')] })
  assert.equal(useNavStore.getState().currentPage, 'ext:sketch-editor')

  useExtensionsStore.setState({ pageExtensions: [ext('viewer')] })
  assert.equal(useNavStore.getState().currentPage, 'models')
  assert.deepEqual(useNavStore.getState().openedExtensionPages, ['ext:viewer'])

  // Removing a page in the background leaves the user where they are.
  nav.navigate('home')
  useExtensionsStore.setState({ pageExtensions: [] })
  assert.equal(useNavStore.getState().currentPage, 'home')
  assert.deepEqual(useNavStore.getState().openedExtensionPages, [])
})

test('a file is offered to the pages that declare its type', () => {
  const pages = [{ id: 'a', opens: ['glb', 'vox'] }, { id: 'b' }, { id: 'c', opens: ['glb'], corrupted: true }]
  const ids = (name: string) => pagesOpening(pages, name).map((p) => p.id)
  assert.deepEqual(ids('Exports/House.GLB'), ['a'])
  assert.deepEqual(ids('Exports/house.stl'), [])
  assert.deepEqual(ids('Exports/v1.glb/readme'), [])
})

test('a file waits for its page, is taken once, and goes away with the page', () => {
  const ext = (id: string) => ({ type: 'page', id, name: id, trusted: false, builtin: false, entry: 'index.html', nodes: [] }) as PageExtension
  const file = (name: string) => ({ name, path: null, bytes: new Uint8Array([1]) })
  const nav = () => useNavStore.getState()
  useExtensionsStore.setState({ pageExtensions: [ext('one'), ext('two')] })

  nav().openInPage('one', file('old.glb'))
  nav().openInPage('one', file('new.glb'))
  assert.equal(nav().currentPage, 'ext:one')
  assert.ok(nav().openedExtensionPages.includes('ext:one'))
  assert.equal(nav().takePageFile('two'), null)
  assert.equal(nav().takePageFile('one')?.name, 'new.glb')
  assert.equal(nav().takePageFile('one'), null)

  nav().openInPage('two', file('x.glb'))
  useExtensionsStore.setState({ pageExtensions: [ext('one')] })
  assert.deepEqual(nav().pageFiles, {})
  useExtensionsStore.setState({ pageExtensions: [] })
})

test('a left page stays loaded, unless its manifest says otherwise', () => {
  const ext = (id: string, keepAlive?: boolean) => ({ type: 'page', id, name: id, trusted: false, builtin: false, entry: 'index.html', nodes: [], keepAlive }) as PageExtension
  const nav = () => useNavStore.getState()
  useExtensionsStore.setState({ pageExtensions: [ext('light'), ext('heavy', false)] })
  nav().navigate('ext:light')
  nav().navigate('ext:heavy')
  nav().navigate('ext:heavy')
  assert.deepEqual(nav().openedExtensionPages, ['ext:light', 'ext:heavy'])
  nav().navigate('home')
  assert.deepEqual(nav().openedExtensionPages, ['ext:light'])
  nav().openInPage('heavy', { name: 'x.glb', path: null, bytes: new Uint8Array([1]) })
  assert.deepEqual(nav().openedExtensionPages, ['ext:light', 'ext:heavy'])
  assert.equal(nav().takePageFile('heavy')?.name, 'x.glb')
  useExtensionsStore.setState({ pageExtensions: [] })
})
