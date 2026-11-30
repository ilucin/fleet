# arch-viewer

The architecture viewer: one zoomable canvas over an architecture model
([docs/architecture-model.md](../../docs/architecture-model.md)). It has semantic zoom (boxes open
in place as you zoom), perspectives (structure, data flow, entities, use cases), flows played step
by step, and a diff mode (added, changed and removed items marked, plus a change list).

Fleet's web server imports it to draw [architecture maps](../../docs/architecture.md#architecture-maps).
Any other tool can import it to render a model to a page.

```js
import { canvasData, seedFirstView, renderPage } from '<fleet>/web/arch-viewer/index.mjs'

const data = canvasData(model)              // model JSON → what the canvas draws
// optional: lay the first view out ahead of time, so a static page draws at once
await seedFirstView(data, new (await import('elkjs/lib/elk.bundled.js')).default())
fs.writeFileSync('index.html', renderPage(data))   // self-contained; opens from file:// too
```

- `index.mjs` is dependency-free (node: built-ins only). Only `seedFirstView` needs elkjs (a
  peer dependency), and you pass it in. Without a seed, the page lays out the first view itself.
- `template.html`: the viewer (canvas 2D and d3-zoom, no framework). It loads d3 and elkjs from
  jsdelivr (pinned) and Inter from Google Fonts.
  - `?theme=light|dark|auto` overrides the stored theme (an embedding app passes its own).
  - `window.__map` exposes the state (selection, camera, open boxes) to an embedding page on the
    same origin, and to screenshot scripts.
- `layout.js`: the expansion-state layout (ELK, bottom-up per box). It is inlined into the page,
  and Node imports it for `seedFirstView`.
- `render(template, data, live)` fills a custom template, with `live` for a page that listens for
  server-sent `model` events (a dev server with hot reload).

It started as the viewer of another repo's architecture pilot. That repo keeps its own copy for now; any change to the shared files (`template.html`, `layout.js`, the model → canvas step) has to be made in both until one consumes the other.
