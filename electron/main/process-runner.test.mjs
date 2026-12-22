/**
 * Process-extension runners are cached per extension id and reused across
 * workflow runs. The cache must not hand back a runner that was built for
 * different arguments: the workspace folder is baked into each runner, so after
 * the user moves the workspace in Settings (which updates the backend at
 * runtime, without a restart) a stale runner keeps writing node output into the
 * old folder, where the viewer can no longer find it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'

function loadModule() {
  const require = createRequire(import.meta.url)
  const result = buildSync({
    entryPoints: [resolve('electron/main/process-runner.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron'],
  })
  // process-runner imports electron's `app` (the Python runner reads it when it
  // spawns); the real package cannot load outside Electron, so hand it a stub.
  const app = { isPackaged: false, getAppPath: () => process.cwd() }
  const module = { exports: {} }
  const dependencies = (name) => (name === 'electron' ? { app } : require(name))
  vm.runInNewContext(result.outputFiles[0].text, {
    module, exports: module.exports, require: dependencies, process, console, Buffer, setTimeout, clearTimeout,
  })
  return module.exports
}

// A JS process extension that reports the workspace it was given, plus how many
// runs this worker has served (module state survives only while it is reused).
function makeJsExtension(root) {
  const extDir = join(root, 'js-ext')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(join(extDir, 'processor.js'), [
    'let runs = 0',
    'module.exports = async (input, params, context) => {',
    '  runs += 1',
    '  return { filePath: context.workspaceDir, text: String(runs) }',
    '}',
    '',
  ].join('\n'))
  return extDir
}

// A "Python" process extension driven through the same stdin/stdout protocol.
// Node stands in for the interpreter so the test needs no Python install.
function makeStdioExtension(root) {
  const extDir = join(root, 'py-ext')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(join(extDir, 'processor.cjs'), [
    "let raw = ''",
    "process.stdin.on('data', (chunk) => { raw += chunk })",
    "process.stdin.on('end', () => {",
    '  const data = JSON.parse(raw)',
    "  process.stdout.write(JSON.stringify({ type: 'done', result: { filePath: data.workspaceDir } }) + '\\n')",
    '})',
    '',
  ].join('\n'))
  return extDir
}

test('a JS process runner follows the workspace after it moves', async () => {
  const { getProcessRunner, terminateAllProcessRunners } = loadModule()
  const root = mkdtempSync(join(tmpdir(), 'modly-runner-js-'))
  const extDir = makeJsExtension(root)
  const oldWorkspace = join(root, 'workspace-old')
  const newWorkspace = join(root, 'workspace-new')
  try {
    const before = await getProcessRunner('js-ext', extDir, 'processor.js', oldWorkspace, root).run({}, {})
    assert.equal(before.filePath, oldWorkspace)

    const after = await getProcessRunner('js-ext', extDir, 'processor.js', newWorkspace, root).run({}, {})
    assert.equal(after.filePath, newWorkspace)
  } finally {
    terminateAllProcessRunners()
  }
})

test('a Python process runner follows the workspace after it moves', async () => {
  const { getPythonProcessRunner, terminateAllProcessRunners } = loadModule()
  const root = mkdtempSync(join(tmpdir(), 'modly-runner-py-'))
  const extDir = makeStdioExtension(root)
  const oldWorkspace = join(root, 'workspace-old')
  const newWorkspace = join(root, 'workspace-new')
  try {
    const before = await getPythonProcessRunner('py-ext', process.execPath, extDir, 'processor.cjs', oldWorkspace, root).run({}, {})
    assert.equal(before.filePath, oldWorkspace)

    const after = await getPythonProcessRunner('py-ext', process.execPath, extDir, 'processor.cjs', newWorkspace, root).run({}, {})
    assert.equal(after.filePath, newWorkspace)
  } finally {
    terminateAllProcessRunners()
  }
})

test('unchanged arguments keep reusing the same warm runner', async () => {
  const { getProcessRunner, terminateAllProcessRunners } = loadModule()
  const root = mkdtempSync(join(tmpdir(), 'modly-runner-reuse-'))
  const extDir = makeJsExtension(root)
  const workspace = join(root, 'workspace')
  try {
    const first = getProcessRunner('js-ext', extDir, 'processor.js', workspace, root)
    assert.equal((await first.run({}, {})).text, '1')

    const second = getProcessRunner('js-ext', extDir, 'processor.js', workspace, root)
    assert.equal(second, first)
    // Same worker thread: its module state carried over instead of reloading.
    assert.equal((await second.run({}, {})).text, '2')
  } finally {
    terminateAllProcessRunners()
  }
})

test('JS and Python process runners strip HF token env vars from process.env', async () => {
  const { getProcessRunner, getPythonProcessRunner, terminateAllProcessRunners } = loadModule()
  const root = mkdtempSync(join(tmpdir(), 'modly-runner-env-'))
  const jsDir = join(root, 'js-env')
  const pyDir = join(root, 'py-env')
  mkdirSync(jsDir, { recursive: true })
  mkdirSync(pyDir, { recursive: true })

  writeFileSync(join(jsDir, 'processor.js'), [
    'module.exports = async () => ({',
    '  text: JSON.stringify({',
    '    hf: process.env.HF_TOKEN ?? null,',
    '    hub: process.env.HUGGING_FACE_HUB_TOKEN ?? null,',
    '    legacy: process.env.HUGGINGFACE_HUB_TOKEN ?? null,',
    '  }),',
    '})',
    '',
  ].join('\n'))

  writeFileSync(join(pyDir, 'processor.cjs'), [
    "process.stdin.resume()",
    "process.stdin.on('end', () => {",
    '  const text = JSON.stringify({',
    '    hf: process.env.HF_TOKEN ?? null,',
    '    hub: process.env.HUGGING_FACE_HUB_TOKEN ?? null,',
    '    legacy: process.env.HUGGINGFACE_HUB_TOKEN ?? null,',
    '  })',
    "  process.stdout.write(JSON.stringify({ type: 'done', result: { text } }) + '\\n')",
    '})',
    '',
  ].join('\n'))

  const prev = {
    HF_TOKEN: process.env.HF_TOKEN,
    HUGGING_FACE_HUB_TOKEN: process.env.HUGGING_FACE_HUB_TOKEN,
    HUGGINGFACE_HUB_TOKEN: process.env.HUGGINGFACE_HUB_TOKEN,
  }
  process.env.HF_TOKEN = 'hf_secret'
  process.env.HUGGING_FACE_HUB_TOKEN = 'hf_hub_secret'
  process.env.HUGGINGFACE_HUB_TOKEN = 'hf_legacy_secret'
  try {
    const jsRes = await getProcessRunner('js-env', jsDir, 'processor.js', root, root).run({}, {})
    assert.deepEqual(JSON.parse(jsRes.text), { hf: null, hub: null, legacy: null })

    const pyRes = await getPythonProcessRunner('py-env', process.execPath, pyDir, 'processor.cjs', root, root).run({}, {})
    assert.deepEqual(JSON.parse(pyRes.text), { hf: null, hub: null, legacy: null })
  } finally {
    terminateAllProcessRunners()
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})
