# Page extensions

A page extension adds a page to Modly's sidebar: an editor, a viewer, a tool with its own screen. It is the third extension type, next to `model` and `process`.

> The API is experimental (`apiVersion: 0`). It can change until a second page uses it.

## A minimal page

```
my-page/
  manifest.json
  ui/index.html
  ui/app.js
```

```json
{
  "id": "my-page",
  "name": "My page",
  "version": "0.1.0",
  "description": "What it does",
  "author": "you",
  "type": "page",
  "entry": "ui/index.html",
  "icon": "M4 5h16v14H4zM4 9h16",
  "opens": ["glb"]
}
```

| Field | Rule |
| --- | --- |
| `id` | Starts with a letter, then lowercase letters, digits and hyphens. It is the host of the page's URL. |
| `name` | Also the sidebar label, on two short lines at most. |
| `entry` | An `.html` file, `index.html` by default. Its folder is the root of the page: files outside it are never served. |
| `icon` | Optional. The `d` attribute of one 24×24 stroked SVG path. |
| `opens` | Optional. The file types the page opens, in lowercase and without the dot. See [Opening a file](#opening-a-file). |
| `keepAlive` | Optional, `true` by default. `false` unloads the page each time the user leaves it. See [Lifecycle](#lifecycle). |
| `uses` | Optional. The ids of the model extensions the page runs, 10 at most. See [Running a model](#running-a-model). |
| `nodes` | Not allowed. Ship nodes as a separate `model` or `process` extension. |

Install it like any extension: **Extensions › Link local folder** while you work on it, **Install from GitHub** for users. Modly runs no build and no `npm install` for a page, so commit the built files.

After an edit, use the **Sync** button in the extension's panel to reload the page.

## What a page can do

A page runs in an iframe with its own origin, `modly-ext://<id>/`. It has no access to Modly's interface, to `window.electron` or to the local API, and no network access. Everything it loads must ship in its folder, and inline scripts are blocked.

Modules, workers, WebAssembly, WebGL, `localStorage` and IndexedDB work as on any site. Web Audio works too; `<audio>` and `<video>` are blocked. Storage belongs to the extension and survives restarts. It also survives an uninstall, unless the user ticks **Also delete the page's data**.

To reach Modly, load the host script, which Modly serves itself:

```html
<script src="/__modly/host.js"></script>
```

```js
await modly.ready                    // { extensionId, apiVersion }

await modly.library.list()           // [{ path, name, kind, updatedAt }]
await modly.library.read(path)       // Uint8Array
await modly.library.save({           // { path }
  name: 'house.glb',
  bytes,                             // Blob, ArrayBuffer, typed array or string
  overwrite: false,                  // true replaces the page's own file of that name
})
```

- `list` also returns files the Library has no type for, with `kind: null`, so a page can have its own format.
- `save` writes to `Exports/<extension id>/`. Without `overwrite`, a taken name becomes `house-2.glb`.
- Files can be `glb`, `obj`, `stl`, `ply`, `splat`, `vox`, `bvh`, `npz`, `json`, `txt`, `png`, `jpg` or `webp`, up to 512 MB.
- A call that fails rejects with an `Error` you can show to the user.

`window.modly` is missing in a plain browser. Fall back to file inputs and downloads there, and you can develop the page without Modly.

## Projects

A project is a folder of files that keeps its structure. Use it for work made of several files; use `library.save` for a finished asset the user should find in the Library.

```js
await modly.projects.save({          // creates the project, or replaces all of it
  name: 'Castle',
  files: [
    { path: 'scene.json', bytes: JSON.stringify(scene) },
    { path: 'assets/tree.glb', bytes: glb },
  ],
})
await modly.projects.write('Castle', 'scene.json', JSON.stringify(scene))  // one file

await modly.projects.list()                       // [{ name, updatedAt }], last changed first
await modly.projects.files('Castle')              // [{ path, size }]
await modly.projects.read('Castle', 'scene.json') // Uint8Array
await modly.projects.delete('Castle')             // to the system's trash
```

- `write` leaves the other files alone: use it to save the work as it changes. It creates the project if needed.
- A `save` or `write` that fails leaves the previous version in place.
- Projects are in `Projects/<extension id>/` of the workspace. The Library does not show them, and a page only sees its own. They stay when the extension is uninstalled.
- A project holds 2000 files and 512 MB at most, in the formats of `library.save`. Paths use `/`, and names take letters, digits, spaces and `. _ - ( )`.

## Running a model

A page can run the models of the extensions it lists in `uses`, like `"uses": ["trellis2"]`. For now, only models that turn one image or one text into a mesh.

```js
await modly.tasks.available()
// [{ id: 'trellis2/generate', name, input, ready, params: [{ id, label, type, default, min, max, options }] }]

const task = await modly.tasks.run({
  model: 'trellis2/generate',
  image,                             // PNG, JPEG or WebP: Blob, ArrayBuffer or typed array
  params: { ss_steps: 12 },          // optional: the others keep their default
})
task.onProgress(({ status, progress, step }) => { /* progress: 0 to 100 */ })
const { path } = await task.result   // rejects if the task fails or is cancelled
const glb = await modly.library.read(path)

// a model whose input is 'text'
await modly.tasks.run({ model: 'voxel-generator/text-to-voxel', prompt: 'a red house' })

await task.cancel()
await modly.tasks.list()             // the page's tasks since Modly started, finished ones included
```

- The first `run` asks the user. A yes is kept, until the page lists another model; a no holds until Modly restarts.
- `available` leaves out the extensions that are not installed. `ready` is false while the weights are missing: `run` then fails, as a page cannot download them.
- `params` takes the numbers and choices that `available` returns. Other text settings keep their default.
- `input` is `'image'` or `'text'`: pass `image` or `prompt`, never both. A prompt is 2000 characters at most, and line breaks become spaces.
- An image is 20 MB and 8192 pixels a side at most. A page can have 5 `run` calls waiting for their answer: await them.
- Tasks run one at a time, and 10 can wait, all pages together. The user sees them in the Queue and can cancel them there.
- The result goes to `Exports/<extension id>/`.
- A task goes on when the page is closed: call `list` at startup to find it again. Uninstalling the extension cancels it. Installing, updating or removing any extension reloads Modly's engine, which stops the current run with an error.

## Disk space

A page can use 5 GB: its browser storage, its projects and its files in `Exports/` count together. Past that, Modly asks the user, and each yes adds 5 GB.

- A save waits for the answer, and fails if the user says no. Modly does not ask again until it restarts.
- A page that goes over with its browser storage is closed on a no, or if it stores 1 GB more before the user answers.
- Pages leave 5 GB free on the disk. Below that, a page can still write 100 MB, to save ongoing work.

## Opening a file

A page that lists file types in `opens` gets an **Open in …** button on those files, in the Library and in the Export menu of Generate's viewer. Modly then shows the page and hands it the file:

```js
modly.onOpen(({ name, path, bytes }) => {
  // bytes: Uint8Array
  // path: Library path, or null when the file is not in the Library
})
```

- Modly holds the file until the page calls `onOpen`, so a page that is still loading misses nothing. Call it once the page can handle a file.
- The page may already have work open. Ask before replacing it.
- The Library hides files it has no type for, like `.vox`. Once a page opens them, it lists them, and a double-click opens them in that page.

## Lifecycle

- The page loads the first time it is opened, then stays loaded. When another page shows, it keeps its state and `requestAnimationFrame` stops.
- The rest does not stop by itself: workers and sound go on, and timers only slow down. When Modly is minimized, nothing stops. Pause simulations and sound yourself:

```js
modly.visible                                  // true while the page is on screen
modly.onVisibilityChange((visible) => {        // also called when Modly is minimized
  if (visible) simulation.resume()
  else simulation.pause()
})
```

- A heavy page, with a large scene or a simulation, can set `"keepAlive": false` in its manifest. Leaving it then unloads it, which stops its workers and sound and frees its memory a few seconds later. It starts again when the user comes back. Save the work as it changes: nothing asks the page before it is unloaded. Minimizing Modly does not unload it.
- To warn about unsaved changes when Modly closes, use `beforeunload`:

```js
addEventListener('beforeunload', (event) => { if (dirty) event.preventDefault() })
```

- Modly runs this handler without leaving the page, when the window closes and when an automatic update is ready: the first asks the user, the second waits. Keep the handler free of side effects.
- `alert`, `confirm`, `prompt` and `print` do nothing: they would freeze Modly. Use a `<dialog>`.
- Uninstalling, updating or syncing the extension reloads or removes the page without asking. Save drafts to IndexedDB.
- While the page has the focus, it gets the keyboard, not Modly.

## Trust

The isolation covers the page only. A `model` or `process` extension still runs Python or Node code with the user's rights. A page that runs a model can only send it an image or a prompt, numbers and choices: no other text, and no path setting. The model itself has network access, and can send on what it is given.
