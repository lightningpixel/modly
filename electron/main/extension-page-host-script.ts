/**
 * The script a page loads from /__modly/host.js. It defines `window.modly`,
 * whose calls travel over a MessagePort handed over by the app (see
 * src/shared/pages/ExtensionPages.tsx). Plain browser JavaScript, kept as a
 * string: it is served to the pages, never run here.
 */
export const EXTENSION_PAGE_HOST_SCRIPT = /* js */ `(() => {
  'use strict'
  const pending = new Map()
  let port = null
  let lastId = 0
  let visible = true
  const visibilityListeners = []
  const openListeners = []
  const tasks = new Map()

  // One failing listener must not silence the others.
  function emit(listeners, value) {
    for (const listener of listeners) {
      try { listener(value) } catch (error) { reportError(error) }
    }
  }

  function onEvent(data) {
    if (data.event === 'visibility' && data.visible !== visible) {
      visible = data.visible
      emit(visibilityListeners, visible)
    }
    if (data.event === 'task') {
      taskOf(data.task)
      tasks.get(data.task.id).update(data.task)
    }
    if (data.event === 'open') emit(openListeners, data.file)
  }

  // One object per task, kept up to date by the news, which can come before the reply of tasks.run.
  function taskOf(state) {
    const known = tasks.get(state.id)
    if (known) return known.task
    const listeners = []
    let current = state
    let settle
    const result = new Promise((resolve, reject) => { settle = { resolve, reject } })
    // A page may follow the status instead of the result.
    result.catch(() => {})
    const task = Object.freeze({
      id: state.id,
      model: state.model,
      get status() { return current.status },
      get progress() { return current.progress },
      get step() { return current.step },
      result,
      onProgress: (listener) => addListener(listeners, listener, 'tasks: onProgress'),
      cancel: () => call('tasks.cancel', { id: state.id }),
    })
    const isOver = () => current.status !== 'pending' && current.status !== 'running'
    function finish() {
      if (current.status === 'done') settle.resolve({ path: current.path })
      else if (isOver()) settle.reject(new Error(current.error || 'The task was cancelled'))
    }
    function update(next) {
      if (isOver()) return
      current = next
      emit(listeners, { status: current.status, progress: current.progress, step: current.step })
      finish()
    }
    tasks.set(state.id, { task, update })
    finish()
    return task
  }

  const ready = new Promise((resolve) => {
    window.addEventListener('message', function onConnect(event) {
      if (event.source !== window.parent || !event.data || event.data.type !== 'modly:connect') return
      window.removeEventListener('message', onConnect)
      port = event.ports[0]
      port.onmessage = ({ data }) => {
        if (data.event) { onEvent(data); return }
        const call = pending.get(data.id)
        if (!call) return
        pending.delete(data.id)
        if ('error' in data) call.reject(new Error(data.error))
        else call.resolve(data.result)
      }
      resolve(Object.freeze(event.data.info))
    })
  })

  async function call(method, params) {
    await ready
    return new Promise((resolve, reject) => {
      const id = ++lastId
      pending.set(id, { resolve, reject })
      port.postMessage({ id, method, params })
    })
  }

  async function toBytes(data) {
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    if (typeof data === 'string') return new TextEncoder().encode(data)
    throw new TypeError('modly: bytes must be a Blob, a buffer or a string')
  }

  function addListener(listeners, listener, name) {
    if (typeof listener !== 'function') throw new TypeError('modly.' + name + ' needs a function')
    listeners.push(listener)
  }

  window.modly = Object.freeze({
    ready,
    get visible() { return visible },
    onVisibilityChange: (listener) => addListener(visibilityListeners, listener, 'onVisibilityChange'),
    // Modly holds the file to open until the page says it listens.
    onOpen: (listener) => {
      addListener(openListeners, listener, 'onOpen')
      if (openListeners.length === 1) ready.then(() => port.postMessage({ event: 'accepts-open' }))
    },
    library: Object.freeze({
      list: () => call('library.list'),
      read: (path) => call('library.read', { path }),
      save: async ({ name, bytes, overwrite = false }) =>
        call('library.save', { name, bytes: await toBytes(bytes), overwrite }),
    }),
    projects: Object.freeze({
      list: () => call('projects.list'),
      files: (name) => call('projects.files', { name }),
      read: (name, path) => call('projects.read', { name, path }),
      save: async ({ name, files }) => call('projects.save', {
        name,
        files: await Promise.all([...files].map(async ({ path, bytes }) => ({ path, bytes: await toBytes(bytes) }))),
      }),
      write: async (name, path, bytes) => call('projects.write', { name, path, bytes: await toBytes(bytes) }),
      delete: (name) => call('projects.delete', { name }),
    }),
    tasks: Object.freeze({
      available: () => call('tasks.available'),
      list: async () => (await call('tasks.list')).map(taskOf),
      run: async ({ model, image, prompt, params = {} }) =>
        taskOf(await call('tasks.run', { model, image: image && await toBytes(image), prompt, params })),
    }),
  })
  window.parent.postMessage({ type: 'modly:hello' }, '*')
})()
`
