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
  "icon": "M4 5h16v14H4zM4 9h16"
}
```

| Field | Rule |
| --- | --- |
| `id` | Starts with a letter, then lowercase letters, digits and hyphens. It is the host of the page's URL. |
| `name` | Also the sidebar label, on two short lines at most. |
| `entry` | An `.html` file, `index.html` by default. Its folder is the root of the page: files outside it are never served. |
| `icon` | Optional. The `d` attribute of one 24×24 stroked SVG path. |
| `nodes` | Not allowed. Ship nodes as a separate `model` or `process` extension. |

Install it like any extension: **Extensions › Link local folder** while you work on it, **Install from GitHub** for users. Modly runs no build and no `npm install` for a page, so commit the built files.

After an edit, use the **Sync** button in the extension's panel to reload the page.

## What a page can do

A page runs in an iframe with its own origin, `modly-ext://<id>/`. It has no access to Modly's interface, to `window.electron` or to the local API, and no network access. Everything it loads must ship in its folder, and inline scripts are blocked.

Modules, workers, WebAssembly, WebGL, `localStorage` and IndexedDB work as on any site. Audio and video are not supported for now. Storage belongs to the extension and survives restarts. It also survives an uninstall, unless the user ticks **Also delete the page's data**.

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

## Lifecycle

- The page loads the first time it is opened, then stays loaded. When another page shows, it keeps its state and `requestAnimationFrame` stops.
- To warn about unsaved changes when Modly closes, use `beforeunload`:

```js
addEventListener('beforeunload', (event) => { if (dirty) event.preventDefault() })
```

- Modly runs this handler without leaving the page, when the window closes and when an automatic update is ready: the first asks the user, the second waits. Keep the handler free of side effects.
- `alert`, `confirm`, `prompt` and `print` do nothing: they would freeze Modly. Use a `<dialog>`.
- Uninstalling, updating or syncing the extension reloads or removes the page without asking. Save drafts to IndexedDB.
- While the page has the focus, it gets the keyboard, not Modly.

## Trust

The isolation covers the page only. A `model` or `process` extension still runs Python or Node code with the user's rights.
