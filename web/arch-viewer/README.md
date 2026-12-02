# arch-viewer

The architecture viewer: one zoomable canvas over an architecture model. It has semantic zoom (boxes open in place as you zoom), a landing panel (where to start, the domains, an index of every repo and of every use case), perspectives (structure, data flow, entities, use cases, deployment), flows played step by step, and a diff mode (added, changed and removed items marked, plus a change list).

It is generic: it reads model JSON and knows nothing about the system it draws. It is developed next to the tool that writes the models, in [productiveio/architecture-viewer](https://github.com/productiveio/architecture-viewer) at `app/viewer/`; other tools copy the folder as is (Fleet: `scripts/sync-arch-viewer.sh <checkout>`, which also writes `SOURCE`: the commit it copied). Change it at the source, then sync.

```js
import { canvasData, seedFirstView, renderPage } from './arch-viewer/index.mjs'

const data = canvasData(model)              // model JSON → what the canvas draws
// optional: lay the first view out ahead of time, so a static page draws at once
await seedFirstView(data, new (await import('elkjs/lib/elk.bundled.js')).default())
fs.writeFileSync('index.html', renderPage(data))   // self-contained; opens from file:// too
```

- `index.mjs` is dependency-free (node: built-ins only). Only `seedFirstView` needs elkjs (a peer dependency), and you pass it in. Without a seed, the page lays out the first view itself.
- `template.html`: the viewer (canvas 2D and d3-zoom, no framework). It loads d3 and elkjs from jsdelivr (pinned) and Inter from Google Fonts.
  - `?theme=light|dark|auto` overrides the stored theme (an embedding app passes its own).
  - `window.__map` exposes the state (selection, camera, open boxes) to an embedding page on the same origin, and to screenshot scripts.
- `layout.js`: the expansion-state layout (ELK, bottom-up per box). It is inlined into the page, and Node imports it for `seedFirstView`.
- `render(template, data, live)` fills a custom template, with `live` for a page that listens for server-sent `model` events (a dev server with hot reload).

## The model

The full contract is Fleet's `docs/architecture-model.md`. In short: `elements` (boxes: `id`, `kind`, `title`, `parent` or `group`, optional `repo` + `"scope": "central"` for a repo's container), `groups` (labelled regions: domains), `entities` (records inside a datastore, with `links`), `relations` (edges: `source`, `target`, `kind`, `title`, optional `contract`, `evidence`, `via`, `tags`), `flows` (use cases: numbered `steps`), `contracts` (where a relation's contract points), `repos` (`remote` or `url`, for links), optional `name` and `source` (the title), and a `diff` summary in a diff.

What the landing and the deployment perspective read:

- **Domains** are the groups that hold repos' containers; their `description` shows on the landing. A group that holds only `external` elements starts closed.
- **A flow's home** is the container whose id prefixes the flow's id (`Exporter.QueuedExport` lives in `Exporter`); a flow with no such prefix is listed under "Across services".
- **Deployment** (optional fields): a relation with `"deploy": "runs"` (a deployment node runs a container or one of its parts) or `"deploy": "backs"` (a managed store or queue is a store or queue of the model) is drawn only in the Deployment perspective, which shows up when the model has any. An element with `"deploy": "<where>"` runs somewhere no node of the model states (an app store, installers on a download site).
- **Planes** (optional): `planes: [{id, title, description}]` and a `plane` on elements, groups, entities, relations and flows; a relation with `"cross": true` joins two planes. The page then shows one plane at a time (a switch in the bar, `?plane=<id>`), each with its own landing, and draws the other planes' boxes that a relation of this plane or a cross one reaches in a closed region `__away` ("Where it meets …"), faded. `planeView(data, plane)` (in `layout.js`) is that cut; `seedFirstView` seeds each plane's first view. A diff ignores planes.
- A `system` element with a `repo` (an infra repo, say) is a box like a service; a `system` without one is the labelled region the landscape draws around the system.
